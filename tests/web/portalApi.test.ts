import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import type { PortalAction, PortalObservation } from "../../src/portal/protocol.js";
import { ASSISTED_WAIT_MS, PortalTaskRepo, STEP_DEADLINE_MS, type PortalTaskRow } from "../../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { loadProfile, saveProfile } from "../../src/profile/store.js";
import { createApp } from "../../src/web/app.js";

const HOST = "127.0.0.1:4477";
const TOKEN = "ab".repeat(32);
const EXT_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const URL1 = "https://www.naukri.com/job-listings-react-developer-acme-1";
const URL2 = "https://www.naukri.com/job-listings-node-developer-acme-2";
const NEXT = `http://${HOST}/api/portal/next`;
const REPORT = `http://${HOST}/api/portal/report`;
const LOGIN: PortalObservation = { kind: "login" };
const FAKE_LEASE = "f".repeat(32);
const OTHER_EXT_ORIGIN = `chrome-extension://${"b".repeat(32)}`;

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  async triage(): Promise<Triage> {
    throw new Error("no AI in portal api tests");
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "s", body: "b", factsUsed: [], unknownQuestion: null };
  }
  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

class FakeSender implements EmailSender {
  async send(_mail: OutgoingEmail): Promise<{ messageId: string }> {
    return { messageId: "<id@test>" };
  }
}

type Decide = (task: PortalTaskRow, observation: PortalObservation) => Promise<PortalAction>;

function setup(opts: { now?: () => Date; settings?: Partial<Settings>; decide?: Decide } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-portal-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  const secrets: Secrets = {
    anthropicApiKey: "sk-ant-test-1234567890",
    gmailAddress: "me@gmail.com",
    gmailAppPassword: "abcd efgh ijkl mnop",
    extensionToken: TOKEN,
  };
  saveSecrets(paths, secrets);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  saveSettings(paths, { ...DEFAULT_SETTINGS, ...opts.settings });

  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const decided: { task: PortalTaskRow; observation: PortalObservation }[] = [];
  const expired: PortalTaskRow[][] = [];
  const rejected: { task: PortalTaskRow; reason: string }[] = [];
  const decide: Decide =
    opts.decide ??
    (async (task, observation) => {
      decided.push({ task, observation });
      return { type: "click_apply" };
    });
  const fetchFn: FetchFn = async () => {
    throw new Error("no network in tests");
  };
  const deps: PipelineDeps & { fetchFn: FetchFn; onSecretsChanged(s: Secrets): void; allowedHosts: string[] } = {
    repo,
    ai: new FakeAi(),
    sender: new FakeSender(),
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: opts.now ?? (() => new Date()),
    openPage: async () => {
      throw new Error("no browser in portal api tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    fetchFn,
    onSecretsChanged: () => {},
    allowedHosts: [HOST, "localhost:4477"],
  };
  const app = createApp({
    ...deps,
    portal: {
      tasks,
      decide,
      onExpired: (rows) => void expired.push(rows),
      onRejected: (task, reason) => void rejected.push({ task, reason }),
    },
  });
  const addTask = (url = URL1, mode: "assisted" | "auto" | "practice" = "assisted", at?: Date) => {
    const jobId = repo.insertJob({ sourceKind: "text", sourceText: "post", sourceUrl: null }).id;
    return tasks.create({ jobId, url, mode }, at ?? (opts.now ? opts.now() : new Date()));
  };
  return { app, tasks, repo, paths, db, decided, expired, rejected, addTask };
}

type App = ReturnType<typeof setup>["app"];

const authHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  host: HOST,
  origin: EXT_ORIGIN,
  authorization: `Bearer ${TOKEN}`,
  ...extra,
});

const getNext = (app: App, headers: Record<string, string> = {}, host = HOST) =>
  app.request(`http://${host}/api/portal/next`, { method: "GET", headers: authHeaders({ host, ...headers }) });

function report(app: App, body: unknown, headers: Record<string, string> = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return app.request(REPORT, {
    method: "POST",
    body: raw,
    headers: authHeaders({ "content-type": "application/json", ...headers }),
  });
}

/** The extension asks for work and gets the task with its lease id: what every later report must carry. */
async function lease(app: App, headers: Record<string, string> = {}): Promise<{ taskId: number; leaseId: string }> {
  const res = await getNext(app, headers);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { taskId: number; leaseId: string };
  return { taskId: body.taskId, leaseId: body.leaseId };
}

const CLOSED = { action: { type: "stop", reason: "task_closed" } };

describe("GET /api/portal/next", () => {
  test("answers 204 when there is no task", async () => {
    const { app } = setup();
    const res = await getNext(app);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
  });

  test("hands out the oldest open task as { taskId, url, mode, step }", async () => {
    const { app, addTask } = setup();
    const first = addTask(URL1, "assisted");
    addTask(URL2, "auto");
    const res = await getNext(app);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      taskId: first.id,
      url: URL1,
      mode: "assisted",
      step: "start",
      leaseId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
  });

  test("a leased task is never handed out again, not even to another extension with the same token", async () => {
    const { app, addTask, tasks } = setup();
    const first = addTask(URL1, "auto");
    addTask(URL2, "auto");
    const mine = await lease(app);
    expect(mine.taskId).toBe(first.id);
    expect((await getNext(app)).status).toBe(204);
    expect((await getNext(app, { origin: OTHER_EXT_ORIGIN })).status).toBe(204);
    expect(tasks.get(first.id)).toMatchObject({ status: "open", step: "start" });
    expect(tasks.isLeaseHolder(first.id, mine.leaseId)).toBe(true);
  });

  test("the task stays leased after reports, until its deadline passes", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks } = setup({ now: () => new Date(now) });
    const task = addTask();
    const mine = await lease(app);
    now += 60_000;
    await report(app, { ...mine, observation: LOGIN });
    now += STEP_DEADLINE_MS - 1;
    expect((await getNext(app)).status).toBe(204);
    expect(tasks.get(task.id)?.status).toBe("open");
    now += 2;
    expect((await getNext(app)).status).toBe(204);
    expect(tasks.get(task.id)?.status).toBe("timeout");
  });

  test("an expired task frees the slot: the next queued task is handed out with its own lease", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask } = setup({ now: () => new Date(now), settings: { portalPacingSeconds: 45 } });
    const first = addTask(URL1, "auto");
    const second = addTask(URL2, "auto");
    const a = await lease(app);
    expect(a.taskId).toBe(first.id);
    now += STEP_DEADLINE_MS + 1;
    const b = await lease(app);
    expect(b.taskId).toBe(second.id);
    expect(b.leaseId).not.toBe(a.leaseId);
  });

  test("the response carries CORS for that extension only, no credentials header and no caching", async () => {
    const { app, addTask } = setup();
    addTask();
    const res = await getNext(app);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")?.toLowerCase()).toContain("origin");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("answers 204 and leaves the task untouched when portalApplyMode is off", async () => {
    const { app, addTask, tasks } = setup({ settings: { portalApplyMode: "off" } });
    const task = addTask();
    const res = await getNext(app);
    expect(res.status).toBe(204);
    expect(tasks.get(task.id)).toMatchObject({ status: "open", lastActionAt: null });
  });

  test("a request with no Origin header still works with the token", async () => {
    const { app, addTask } = setup();
    addTask();
    const res = await app.request(NEXT, { headers: { host: HOST, authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("keeps the pacing gap from the settings between two tasks", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks } = setup({ now: () => new Date(now), settings: { portalPacingSeconds: 120 } });
    const first = addTask(URL1, "auto");
    const second = addTask(URL2, "auto");
    expect(((await (await getNext(app)).json()) as { taskId: number }).taskId).toBe(first.id);
    now += 5_000;
    tasks.close(first.id, "done", new Date(now));
    now += 119_000;
    expect((await getNext(app)).status).toBe(204);
    now += 1_000;
    const res = await getNext(app);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { taskId: number }).taskId).toBe(second.id);
  });

  test.each([
    ["a LinkedIn URL", "https://www.linkedin.com/jobs/view/123"],
    ["a plain http URL", "http://www.naukri.com/job-listings-1"],
    ["naukri.com.evil.io", "https://naukri.com.evil.io/job-listings-1"],
    ["the apex naukri.com", "https://naukri.com/job-listings-1"],
  ])("a stored task with %s is never handed out: it is failed portal_url_rejected and next answers 204", async (_name, url) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, addTask, tasks, db, rejected } = setup();
    const task = addTask();
    // A row that did not come through PortalTaskRepo.create (older data, a direct write).
    db.prepare("UPDATE portal_tasks SET url = ? WHERE id = ?").run(url, task.id);
    const res = await getNext(app);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(tasks.get(task.id)?.status).toBe("failed");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBe("portal_url_rejected");
    expect(rejected[0]?.task.id).toBe(task.id);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(url);
    expect(tasks.isLeaseHolder(task.id, "")).toBe(false);
  });

  test("a task past its deadline is timed out, reported to onExpired and never handed out", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks, expired } = setup({ now: () => new Date(now) });
    const task = addTask();
    await getNext(app);
    now += STEP_DEADLINE_MS + 1;
    const res = await getNext(app);
    expect(res.status).toBe(204);
    expect(tasks.get(task.id)?.status).toBe("timeout");
    expect(expired).toHaveLength(1);
    expect(expired[0]?.map((t) => t.id)).toEqual([task.id]);
  });
});

describe("portal endpoints: authentication and origin", () => {
  test.each([
    ["a missing token", { authorization: "" }],
    ["a wrong token of the same length", { authorization: `Bearer ${"cd".repeat(32)}` }],
    ["a token of another length", { authorization: `Bearer ${TOKEN}00` }],
    ["a wrong scheme", { authorization: `Basic ${TOKEN}` }],
  ])("%s answers 401 with no detail on both routes", async (_name, headers) => {
    const { app, addTask, tasks } = setup();
    const task = addTask();
    const next = await getNext(app, headers);
    expect(next.status).toBe(401);
    expect(await next.text()).not.toMatch(/token/i);
    const rep = await report(app, { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN }, headers);
    expect(rep.status).toBe(401);
    expect(tasks.get(task.id)?.lastActionAt).toBeNull();
  });

  test("error responses for an extension origin carry its CORS header", async () => {
    const { app } = setup();
    const res = await getNext(app, { authorization: "" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
  });

  test("a web page origin with a valid token answers 403 with no CORS headers", async () => {
    const { app, addTask, tasks } = setup();
    const task = addTask();
    const next = await getNext(app, { origin: "https://evil.example" });
    expect(next.status).toBe(403);
    expect(next.headers.get("access-control-allow-origin")).toBeNull();
    const rep = await report(
      app,
      { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN },
      { origin: "https://evil.example" },
    );
    expect(rep.status).toBe(403);
    expect(tasks.get(task.id)?.lastActionAt).toBeNull();
  });

  test("the app's own web origin is refused too", async () => {
    const { app } = setup();
    expect((await getNext(app, { origin: `http://${HOST}` })).status).toBe(403);
    expect((await report(app, { taskId: 1, leaseId: FAKE_LEASE, observation: LOGIN }, { origin: `http://${HOST}` })).status).toBe(403);
  });

  test.each([
    `chrome-extension://${"a".repeat(31)}`,
    `chrome-extension://${"q".repeat(32)}`,
    `chrome-extension://${"a".repeat(32)}/`,
    `moz-extension://${"a".repeat(32)}`,
    "null",
  ])("a malformed extension origin (%s) answers 403", async (origin) => {
    const { app } = setup();
    expect((await getNext(app, { origin })).status).toBe(403);
  });

  test("the Host guard still applies", async () => {
    const { app } = setup();
    expect((await getNext(app, {}, "evil.example:4477")).status).toBe(403);
  });

  test("localhost is an accepted host", async () => {
    const { app } = setup();
    expect((await getNext(app, {}, "localhost:4477")).status).toBe(204);
  });

  test("the CSRF exemption covers the report route only for the extension, not for a web origin", async () => {
    const { app } = setup();
    const res = await app.request(REPORT, {
      method: "POST",
      body: JSON.stringify({ taskId: 1, leaseId: FAKE_LEASE, observation: LOGIN }),
      headers: { host: HOST, origin: "https://evil.example", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(403);
  });

  test("another POST from the extension origin is still refused by the CSRF guard", async () => {
    const { app } = setup();
    const res = await app.request(`http://${HOST}/jobs`, {
      method: "POST",
      body: "text=hi",
      headers: { host: HOST, origin: EXT_ORIGIN, authorization: `Bearer ${TOKEN}`, "content-type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(403);
  });
});

describe("OPTIONS on the portal routes", () => {
  const preflight = (app: App, url: string, origin: string | null, method: string) =>
    app.request(url, {
      method: "OPTIONS",
      headers: {
        host: HOST,
        ...(origin === null ? {} : { origin }),
        "access-control-request-method": method,
        "access-control-request-headers": "authorization, content-type",
      },
    });

  test("an extension origin gets the route's method and headers, with no credentials", async () => {
    const { app } = setup();
    const next = await preflight(app, NEXT, EXT_ORIGIN, "GET");
    expect(next.status).toBe(204);
    expect(next.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(next.headers.get("access-control-allow-methods")).toBe("GET");
    expect((next.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("authorization");
    expect(next.headers.get("access-control-allow-credentials")).toBeNull();

    const rep = await preflight(app, REPORT, EXT_ORIGIN, "POST");
    expect(rep.status).toBe(204);
    expect(rep.headers.get("access-control-allow-methods")).toBe("POST");
    expect((rep.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("content-type");
  });

  test("a web origin or no origin gets no CORS headers", async () => {
    const { app } = setup();
    for (const origin of ["https://evil.example", null]) {
      for (const url of [NEXT, REPORT]) {
        const res = await preflight(app, url, origin, "POST");
        expect([...res.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
      }
    }
  });
});

describe("POST /api/portal/report", () => {
  const OBSERVATION: PortalObservation = { kind: "apply_button", button: "apply" };

  test("passes the stored task and the observation to decide and returns its action", async () => {
    const { app, addTask, decided } = setup();
    const task = addTask(URL1, "auto");
    const mine = await lease(app);
    const res = await report(app, { ...mine, observation: OBSERVATION });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ action: { type: "click_apply" } });
    expect(decided).toHaveLength(1);
    expect(decided[0]?.observation).toEqual(OBSERVATION);
    expect(decided[0]?.task).toMatchObject({ id: task.id, url: URL1, mode: "auto" });
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("an answer with fields is returned as given", async () => {
    const action: PortalAction = { type: "answer", fields: [{ id: "years", value: "6" }] };
    const { app, addTask } = setup({ decide: async () => action });
    addTask();
    const res = await report(app, { ...(await lease(app)), observation: { kind: "questions", questions: [] } });
    expect(await res.json()).toEqual({ action });
  });

  test("click_apply moves the task to step apply with a fresh 3-minute deadline", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks } = setup({ now: () => new Date(now) });
    const task = addTask();
    const mine = await lease(app);
    now += 30_000;
    await report(app, { ...mine, observation: OBSERVATION });
    expect(tasks.get(task.id)).toMatchObject({
      step: "apply",
      status: "open",
      deadlineAt: new Date(now + STEP_DEADLINE_MS).toISOString(),
    });
  });

  const stepCases: [PortalAction, string][] = [
    [{ type: "answer", fields: [{ id: "a", value: "b" }] }, "questions"],
    [{ type: "submit" }, "submit"],
  ];
  test.each(stepCases)("%j moves the task to step %s", async (action, step) => {
    const { app, addTask, tasks } = setup({ decide: async () => action });
    const task = addTask();
    await report(app, { ...(await lease(app)), observation: LOGIN });
    expect(tasks.get(task.id)).toMatchObject({ step, status: "open" });
  });

  test("an answer with awaitUser moves the task to waiting_for_user with a 30-minute deadline", async () => {
    const now = new Date("2026-12-04T10:00:00Z");
    const { app, addTask, tasks } = setup({
      now: () => now,
      decide: async () => ({ type: "answer", fields: [], awaitUser: true }),
    });
    const task = addTask();
    await report(app, { ...(await lease(app)), observation: LOGIN });
    expect(tasks.get(task.id)).toMatchObject({
      step: "waiting_for_user",
      deadlineAt: new Date(now.getTime() + ASSISTED_WAIT_MS).toISOString(),
    });
  });

  test("done closes the task as done", async () => {
    const { app, addTask, tasks } = setup({ decide: async () => ({ type: "done" }) });
    const task = addTask();
    const res = await report(app, { ...(await lease(app)), observation: { kind: "confirmation" } });
    expect(await res.json()).toEqual({ action: { type: "done" } });
    expect(tasks.get(task.id)?.status).toBe("done");
  });

  test("stop closes the task as failed", async () => {
    const { app, addTask, tasks } = setup({ decide: async () => ({ type: "stop", reason: "needs_input" }) });
    const task = addTask();
    const res = await report(app, { ...(await lease(app)), observation: LOGIN });
    expect(await res.json()).toEqual({ action: { type: "stop", reason: "needs_input" } });
    expect(tasks.get(task.id)?.status).toBe("failed");
  });

  test("an unknown task answers stop task_closed and does not call decide", async () => {
    const { app, decided } = setup();
    const res = await report(app, { taskId: 999, leaseId: FAKE_LEASE, observation: LOGIN });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(CLOSED);
    expect(decided).toEqual([]);
  });

  test.each(["done", "failed", "timeout"] as const)("a %s task answers stop task_closed", async (status) => {
    const { app, addTask, tasks, decided } = setup();
    const task = addTask();
    tasks.close(task.id, status, new Date());
    const res = await report(app, { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN });
    expect(await res.json()).toEqual(CLOSED);
    expect(decided).toEqual([]);
    expect(tasks.get(task.id)?.status).toBe(status);
  });

  test("a task past its deadline is timed out, onExpired is told, and the answer is task_closed", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks, decided, expired } = setup({ now: () => new Date(now) });
    const task = addTask();
    const mine = await lease(app);
    now += STEP_DEADLINE_MS + 1;
    const res = await report(app, { ...mine, observation: LOGIN });
    expect(await res.json()).toEqual(CLOSED);
    expect(tasks.get(task.id)?.status).toBe("timeout");
    expect(decided).toEqual([]);
    expect(expired.flat().map((t) => t.id)).toEqual([task.id]);
  });

  test("a waiting_for_user task is still live after 3 minutes and closed after 30", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app, addTask, tasks } = setup({
      now: () => new Date(now),
      decide: async () => ({ type: "answer", fields: [], awaitUser: true }),
    });
    const task = addTask();
    const mine = await lease(app);
    await report(app, { ...mine, observation: LOGIN });
    now += 10 * 60_000;
    expect(await (await report(app, { ...mine, observation: LOGIN })).json()).toEqual({
      action: { type: "answer", fields: [], awaitUser: true },
    });
    now += 21 * 60_000;
    expect(await (await report(app, { ...mine, observation: LOGIN })).json()).toEqual(CLOSED);
    expect(tasks.get(task.id)?.status).toBe("timeout");
  });

  test("when portalApplyMode is off the answer is stop portal_off, decide is not called and the task is closed", async () => {
    const { app, addTask, tasks, decided, paths } = setup();
    const task = addTask();
    const mine = await lease(app);
    saveSettings(paths, { ...DEFAULT_SETTINGS, portalApplyMode: "off" });
    const res = await report(app, { ...mine, observation: LOGIN });
    expect(await res.json()).toEqual({ action: { type: "stop", reason: "portal_off" } });
    expect(decided).toEqual([]);
    expect(tasks.get(task.id)?.status).toBe("failed");
  });

  test("an action from decide that breaks the schema becomes stop invalid_action", async () => {
    const bad = { type: "navigate", url: "https://evil.example" } as unknown as PortalAction;
    const { app, addTask, tasks } = setup({ decide: async () => bad });
    const task = addTask();
    const res = await report(app, { ...(await lease(app)), observation: LOGIN });
    expect(await res.json()).toEqual({ action: { type: "stop", reason: "invalid_action" } });
    expect(tasks.get(task.id)?.status).toBe("failed");
  });

  test("a decide that throws becomes stop decision_error, closes the task and logs only the error class", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, addTask, tasks } = setup({
      decide: async () => {
        throw new TypeError("secret sk-ant-test-1234567890 and hr@acme.com");
      },
    });
    const task = addTask();
    const res = await report(app, { ...(await lease(app)), observation: LOGIN });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ action: { type: "stop", reason: "decision_error" } });
    expect(tasks.get(task.id)?.status).toBe("failed");
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("sk-ant");
    expect(logged).not.toContain("hr@acme.com");
  });

  describe("a task stopped without decide leaves no open submit behind", () => {
    type Harness = ReturnType<typeof setup>;

    /** A task whose click may have gone out: its `submitting` row exists, as decide writes it. */
    function withOpenSubmit(h: Harness) {
      const task = h.addTask(URL1, "auto");
      h.repo.recordApplication({
        jobId: task.jobId,
        channel: "portal",
        target: URL1,
        status: "submitting",
        payloadJson: JSON.stringify({ taskId: task.id, url: URL1, mode: "auto", fills: [] }),
        error: null,
      });
      return task;
    }

    function expectClosedAsUnconfirmed(h: Harness, jobId: number) {
      const rows = h.repo.applicationsFor(jobId).filter((a) => a.channel === "portal");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "failed", error: "unconfirmed_submit" });
      expect(JSON.parse(rows[0]?.payloadJson ?? "{}")).toMatchObject({ outcome: "unconfirmed" });
      expect(h.repo.get(jobId)).toMatchObject({ state: "failed", reason: "portal: unconfirmed_submit" });
    }

    test("portal mode switched off: the open row becomes unconfirmed and the job fails portal: unconfirmed_submit", async () => {
      const h = setup();
      const task = withOpenSubmit(h);
      const mine = await lease(h.app);
      saveSettings(h.paths, { ...DEFAULT_SETTINGS, portalApplyMode: "off" });

      const res = await report(h.app, { ...mine, observation: LOGIN });
      expect(await res.json()).toEqual({ action: { type: "stop", reason: "portal_off" } });
      expect(h.tasks.get(task.id)?.status).toBe("failed");
      expectClosedAsUnconfirmed(h, task.jobId);
    });

    test("portal mode off with no submit row changes no job", async () => {
      const h = setup();
      const task = h.addTask(URL1, "auto");
      const before = h.repo.get(task.jobId);
      const mine = await lease(h.app);
      saveSettings(h.paths, { ...DEFAULT_SETTINGS, portalApplyMode: "off" });

      await report(h.app, { ...mine, observation: LOGIN });
      expect(h.repo.get(task.jobId)).toEqual(before);
      expect(h.repo.applicationsFor(task.jobId)).toEqual([]);
    });

    test("a decide that throws: the open row becomes unconfirmed", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const h = setup({
        decide: async () => {
          throw new Error("boom");
        },
      });
      const task = withOpenSubmit(h);
      const res = await report(h.app, { ...(await lease(h.app)), observation: LOGIN });
      expect(await res.json()).toEqual({ action: { type: "stop", reason: "decision_error" } });
      expectClosedAsUnconfirmed(h, task.jobId);
    });

    test("an action that breaks the schema: the open row becomes unconfirmed", async () => {
      const bad = { type: "navigate", url: "https://evil.example" } as unknown as PortalAction;
      const h = setup({ decide: async () => bad });
      const task = withOpenSubmit(h);
      const res = await report(h.app, { ...(await lease(h.app)), observation: LOGIN });
      expect(await res.json()).toEqual({ action: { type: "stop", reason: "invalid_action" } });
      expectClosedAsUnconfirmed(h, task.jobId);
    });

    test("a task that expires: the open row becomes unconfirmed and the caller is not told to fail the job as a timeout", async () => {
      let now = new Date("2026-12-04T10:00:00Z").getTime();
      const h = setup({ now: () => new Date(now) });
      const task = withOpenSubmit(h);
      const mine = await lease(h.app);
      now += STEP_DEADLINE_MS + 1;

      await report(h.app, { ...mine, observation: LOGIN });
      await vi.waitFor(() => expectClosedAsUnconfirmed(h, task.jobId));
      expect(h.tasks.get(task.id)?.status).toBe("timeout");
      // The job already failed as an unconfirmed submit; a timeout failure on top would hide that.
      expect(h.expired.flat().map((t) => t.id)).not.toContain(task.id);
    });

    test("a task that expires without a submit row is still reported to the caller", async () => {
      let now = new Date("2026-12-04T10:00:00Z").getTime();
      const h = setup({ now: () => new Date(now) });
      const task = h.addTask(URL1, "auto");
      const mine = await lease(h.app);
      now += STEP_DEADLINE_MS + 1;

      await report(h.app, { ...mine, observation: LOGIN });
      expect(h.expired.flat().map((t) => t.id)).toEqual([task.id]);
    });

    test("a refused lease changes nothing: the real holder's open row stays open", async () => {
      const h = setup();
      const task = withOpenSubmit(h);
      await lease(h.app);
      const res = await report(h.app, { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN });
      expect(await res.json()).toEqual({ action: { type: "stop", reason: "task_not_leased" } });
      expect(h.tasks.get(task.id)?.status).toBe("open");
      expect(h.repo.applicationsFor(task.jobId).map((a) => a.status)).toEqual(["submitting"]);
    });
  });

  test.each([
    ["not JSON", "{nope"],
    ["not an object", "[]"],
    ["no task id", JSON.stringify({ leaseId: FAKE_LEASE, observation: LOGIN })],
    ["no lease id", JSON.stringify({ taskId: 1, observation: LOGIN })],
    ["an empty lease id", JSON.stringify({ taskId: 1, leaseId: "", observation: LOGIN })],
    ["a string task id", JSON.stringify({ taskId: "1", leaseId: FAKE_LEASE, observation: LOGIN })],
    ["no observation", JSON.stringify({ taskId: 1, leaseId: FAKE_LEASE })],
    ["an unknown observation kind", JSON.stringify({ taskId: 1, leaseId: FAKE_LEASE, observation: { kind: "click_everything" } })],
    ["an observation with an extra key", JSON.stringify({ taskId: 1, leaseId: FAKE_LEASE, observation: { kind: "login", password: "x" } })],
    ["a question with an unsafe id", JSON.stringify({
      taskId: 1,
      leaseId: FAKE_LEASE,
      observation: {
        kind: "questions",
        questions: [{ id: 'a"]', label: "x", kind: "text", required: false, options: [], optionTokens: [], name: null }],
      },
    })],
  ])("%s answers 400 and does not touch the task", async (_name, body) => {
    const { app, addTask, tasks, decided } = setup();
    const task = addTask();
    const res = await report(app, body);
    expect(res.status).toBe(400);
    expect(decided).toEqual([]);
    expect(tasks.get(task.id)?.lastActionAt).toBeNull();
  });

  describe("lease check", () => {
    const NOT_LEASED = { action: { type: "stop", reason: "task_not_leased" } };

    test("a task that was never handed out cannot be reported on: task_not_leased, decide not called, task untouched", async () => {
      const { app, addTask, tasks, decided } = setup();
      const task = addTask();
      const res = await report(app, { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(NOT_LEASED);
      expect(decided).toEqual([]);
      expect(tasks.get(task.id)).toMatchObject({ status: "open", step: "start", lastActionAt: null });
    });

    test("a wrong lease id is refused and does not close or change the holder's task", async () => {
      const { app, addTask, tasks, decided } = setup();
      const task = addTask();
      const mine = await lease(app);
      const before = tasks.get(task.id);
      const res = await report(app, { taskId: task.id, leaseId: "0".repeat(32), observation: LOGIN });
      expect(await res.json()).toEqual(NOT_LEASED);
      expect(decided).toEqual([]);
      expect(tasks.get(task.id)).toEqual(before);
      // The real holder carries on as if nothing happened.
      const ok = await report(app, { ...mine, observation: LOGIN });
      expect(await ok.json()).toEqual({ action: { type: "click_apply" } });
    });

    test("the lease of one task does not work for another: a queued task cannot start while another runs", async () => {
      const { app, addTask, tasks, decided } = setup();
      const running = addTask(URL1, "auto");
      const queued = addTask(URL2, "auto");
      const mine = await lease(app);
      expect(mine.taskId).toBe(running.id);
      const res = await report(app, { taskId: queued.id, leaseId: mine.leaseId, observation: LOGIN });
      expect(await res.json()).toEqual(NOT_LEASED);
      expect(decided).toEqual([]);
      expect(tasks.get(queued.id)).toMatchObject({ status: "open", step: "start", lastActionAt: null });
      expect(tasks.get(running.id)?.status).toBe("open");
    });

    test("a report on a closed task is task_closed, even with a wrong lease", async () => {
      const { app, addTask, tasks } = setup();
      const task = addTask();
      const mine = await lease(app);
      tasks.close(task.id, "done", new Date());
      const res = await report(app, { ...mine, leaseId: FAKE_LEASE, observation: LOGIN });
      expect(await res.json()).toEqual(CLOSED);
    });

    test("every successful report extends the step deadline", async () => {
      let now = new Date("2026-12-04T10:00:00Z").getTime();
      const { app, addTask, tasks } = setup({
        now: () => new Date(now),
        decide: async () => ({ type: "answer", fields: [{ id: "a", value: "b" }] }),
      });
      const task = addTask();
      const mine = await lease(app);
      now += 100_000;
      await report(app, { ...mine, observation: LOGIN });
      expect(tasks.get(task.id)?.deadlineAt).toBe(new Date(now + STEP_DEADLINE_MS).toISOString());
      now += 150_000;
      await report(app, { ...mine, observation: LOGIN });
      expect(tasks.get(task.id)?.deadlineAt).toBe(new Date(now + STEP_DEADLINE_MS).toISOString());
      // 250 s after the lease started, more than 3 minutes: still open because each report renewed it.
      expect((await getNext(app)).status).toBe(204);
      expect(tasks.get(task.id)?.status).toBe("open");
    });

    test("a refused report does not extend the deadline", async () => {
      let now = new Date("2026-12-04T10:00:00Z").getTime();
      const { app, addTask, tasks } = setup({ now: () => new Date(now) });
      const task = addTask();
      await lease(app);
      const deadline = tasks.get(task.id)?.deadlineAt;
      now += 60_000;
      await report(app, { taskId: task.id, leaseId: FAKE_LEASE, observation: LOGIN });
      expect(tasks.get(task.id)?.deadlineAt).toBe(deadline);
    });
  });

  test("a wrong content type answers 415", async () => {
    const { app } = setup();
    const res = await report(app, JSON.stringify({ taskId: 1, leaseId: FAKE_LEASE, observation: LOGIN }), { "content-type": "text/plain" });
    expect(res.status).toBe(415);
  });

  test("a body over the cap answers 413", async () => {
    const { app } = setup();
    const res = await report(app, { taskId: 1, leaseId: FAKE_LEASE, observation: { kind: "unknown", note: "x" }, extra: "c".repeat(300_000) });
    expect(res.status).toBe(413);
  });
});

describe("portal endpoints: rate limit shared with /api/intake", () => {
  const intakeJunk = (app: App) =>
    app.request(`http://${HOST}/api/intake`, {
      method: "POST",
      body: "{}",
      headers: authHeaders({ "content-type": "application/json" }),
    });

  test("intake and portal requests count together: the 31st in a minute answers 429 on either route", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app } = setup({ now: () => new Date(now) });
    for (let i = 0; i < 15; i += 1) expect((await intakeJunk(app)).status).toBe(400);
    for (let i = 0; i < 15; i += 1) expect((await getNext(app)).status).toBe(204);
    const limitedNext = await getNext(app);
    expect(limitedNext.status).toBe(429);
    expect(limitedNext.headers.get("retry-after")).not.toBeNull();
    expect((await intakeJunk(app)).status).toBe(429);
    expect((await report(app, { taskId: 1, leaseId: FAKE_LEASE, observation: LOGIN })).status).toBe(429);
    now += 61_000;
    expect((await getNext(app)).status).toBe(204);
  });

  test("requests with a wrong token do not use up the limit", async () => {
    const { app } = setup();
    for (let i = 0; i < 40; i += 1) {
      expect((await getNext(app, { authorization: `Bearer ${"cd".repeat(32)}` })).status).toBe(401);
    }
    expect((await getNext(app)).status).toBe(204);
  });
});

describe("the portal routes need the portal dependency", () => {
  test("are not mounted when createApp gets no portal deps", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-portal-"));
    tmpDirs.push(dataDir);
    const paths = resolvePaths(dataDir);
    saveSecrets(paths, {
      anthropicApiKey: "sk-ant-test-1234567890",
      gmailAddress: "me@gmail.com",
      gmailAppPassword: "abcd efgh ijkl mnop",
      extensionToken: TOKEN,
    });
    const app = createApp({
      repo: new JobRepo(openDb(":memory:")),
      ai: new FakeAi(),
      sender: new FakeSender(),
      paths,
      getProfile: () => emptyProfile(),
      getSettings: () => DEFAULT_SETTINGS,
      now: () => new Date(),
      openPage: async () => {
        throw new Error("none");
      },
      vault: new Vault(paths),
      mail: { fetchSince: async () => [] },
      getSecrets: () => loadSecrets(paths),
      fetchFn: async () => {
        throw new Error("none");
      },
      onSecretsChanged: () => {},
      allowedHosts: [HOST],
    });
    expect((await getNext(app)).status).toBe(404);
  });
});
