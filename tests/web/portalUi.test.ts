import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Vault } from "../../src/accounts/vault.js";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, makeDedupKey, type JobRow } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import { PortalTaskRepo } from "../../src/portal/tasks.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { createApp } from "../../src/web/app.js";
import { PORTAL_FALLBACK_HELP, escapeHtml, portalHelp } from "../../src/web/views.js";

const HOST = "127.0.0.1:4477";
const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com.";
const NAUKRI_URL = "https://www.naukri.com/job-listings-react-developer-acme-pune-123";
const NAUKRI_TARGET = "https://www.naukri.com/job-listings-react-developer-acme-pune-123";
const SECRETS: Secrets = {
  anthropicApiKey: "sk-ant-test-1234567890",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  async triage(): Promise<Triage> {
    return baseTriage();
  }
  async writeEmail(): Promise<EmailDraft> {
    return { subject: "S", body: "B", factsUsed: [], unknownQuestion: null };
  }
  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];
  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: "<m@test>" };
  }
}

function baseTriage(overrides: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "React Developer",
    location: "Pune",
    isRemote: false,
    contactEmails: [],
    applyUrls: [],
    requirements: ["React"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: POST,
    ...overrides,
  };
}

function setup(opts: { settings?: Partial<Settings>; noPortalTasks?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-portal-web-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  saveSecrets(paths, SECRETS);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  saveSettings(paths, { ...DEFAULT_SETTINGS, practiceMode: false, ...opts.settings });

  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const tasks = new PortalTaskRepo(db);
  const sender = new FakeSender();
  const fetchFn: FetchFn = async () => {
    throw new Error("no network in tests");
  };
  const deps: PipelineDeps & { fetchFn: FetchFn; onSecretsChanged(s: Secrets): void; allowedHosts: string[] } = {
    repo,
    ai: new FakeAi(),
    sender,
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: () => new Date(),
    openPage: async () => {
      throw new Error("no browser in web tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    ...(opts.noPortalTasks ? {} : { portalTasks: tasks }),
    fetchFn,
    onSecretsChanged: () => undefined,
    allowedHosts: [HOST, "localhost:4477"],
  };
  const app = createApp(deps);
  return { app, deps, paths, repo, tasks, sender };
}

function req(app: ReturnType<typeof createApp>, url: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", HOST);
  return app.request(`http://${HOST}${url}`, { ...init, headers });
}

function post(app: ReturnType<typeof createApp>, url: string, extra: Record<string, string> = {}) {
  return req(app, url, {
    method: "POST",
    body: "",
    headers: { "content-type": "application/x-www-form-urlencoded", ...extra },
  });
}

type PortalAppSeed = { status: "sent" | "practiced" | "failed" | "submitting"; payload: Record<string, unknown> | string; error?: string };

/** A job on a Naukri page, written straight to the database the way the pipeline leaves it. */
function portalJob(
  repo: JobRepo,
  opts: {
    state: JobRow["state"];
    reason?: string | null;
    apps?: PortalAppSeed[];
    portalMemo?: { state: string; reason: string | null };
    pendingData?: unknown;
    applyUrls?: string[];
  },
): JobRow {
  const triage = baseTriage({ applyUrls: opts.applyUrls ?? [] });
  const job = repo.insertJob({ sourceKind: "url", sourceText: POST, sourceUrl: NAUKRI_URL });
  const pendingData =
    opts.pendingData !== undefined
      ? opts.pendingData
      : opts.portalMemo
        ? { kind: "channels", channels: { portal: { ...opts.portalMemo, url: NAUKRI_URL } } }
        : undefined;
  repo.update(job.id, {
    state: opts.state,
    reason: opts.reason ?? null,
    triageJson: JSON.stringify(triage),
    dedupKey: makeDedupKey(triage.company, triage.role),
    ...(pendingData !== undefined ? { pendingData: JSON.stringify(pendingData) } : {}),
  });
  for (const a of opts.apps ?? []) {
    repo.recordApplication({
      jobId: job.id,
      channel: "portal",
      target: NAUKRI_TARGET,
      status: a.status,
      payloadJson: typeof a.payload === "string" ? a.payload : JSON.stringify(a.payload),
      error: a.error ?? null,
    });
  }
  return repo.get(job.id) ?? job;
}

const handoffBox = (html: string): string =>
  /<div[^>]*class="warn\b[^"]*"[^>]*>(?:(?!<\/div>)[\s\S])*?<strong>This application needs you\.<\/strong>([\s\S]*?)<form/.exec(html)?.[1] ?? "";

const PORTAL_CODES = [
  "portal_queued",
  "portal_login_required",
  "portal_unknown_page",
  "portal_fill_failed",
  "portal_page_changed",
  "portal_company_site",
  "portal_unconfirmed",
  "portal_file_upload",
  "portal_too_many_steps",
  "portal_timeout",
  "portal_interrupted",
  "portal_off",
  "portal_job_not_ready",
  "portal_url_rejected",
  "portal_runner_error",
  "unconfirmed_submit",
  "fact_check_unresolved",
  "duplicate",
  "daily_cap",
];

describe("portal channel: applications on the job page", () => {
  test("a practice run shows the page, the mode, the outcome and the questions the page asked", async () => {
    const { app, repo } = setup({ settings: { practiceMode: true } });
    const job = portalJob(repo, {
      state: "practiced",
      apps: [
        {
          status: "practiced",
          payload: {
            taskId: 1,
            url: NAUKRI_URL,
            mode: "practice",
            observed: "questions",
            questions: [
              { label: "Notice period", kind: "select", required: true, options: ["Immediate", "1 month"] },
              { label: "Current CTC", kind: "text", required: false, options: [] },
            ],
            outcome: "practiced",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("portal - practiced");
    expect(html).toContain(`<a href="${NAUKRI_URL}" rel="noopener noreferrer" target="_blank">`);
    expect(html).toMatch(/Mode:<\/strong> practice/);
    expect(html).toMatch(/Outcome:<\/strong> practiced/);
    expect(html).toMatch(/only read the page|did not click/i);
    expect(html).toMatch(/<td>Notice period<\/td>\s*<td>select<\/td>\s*<td>yes<\/td>\s*<td>Immediate, 1 month<\/td>/);
    expect(html).toMatch(/<td>Current CTC<\/td>\s*<td>text<\/td>\s*<td>no<\/td>/);
  });

  test("a sent application lists the answers that were given", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "sent",
      apps: [
        {
          status: "sent",
          payload: {
            taskId: 2,
            url: NAUKRI_URL,
            mode: "auto",
            fills: [
              { label: "Notice period", value: "Immediate" },
              { label: "Years of React", value: "5" },
            ],
            submitted: true,
            outcome: "sent",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("portal - sent");
    expect(html).toMatch(/Mode:<\/strong> auto/);
    expect(html).toMatch(/<td>Notice period<\/td>\s*<td>Immediate<\/td>/);
    expect(html).toMatch(/<td>Years of React<\/td>\s*<td>5<\/td>/);
  });

  test("never shows a password, even when one is in the stored answers", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "sent",
      apps: [
        {
          status: "sent",
          payload: {
            url: NAUKRI_URL,
            mode: "auto",
            fills: [
              { label: "Notice period", value: "Immediate" },
              { label: "Password", value: "hunter2-secret" },
            ],
            outcome: "sent",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("Immediate");
    expect(html).not.toContain("hunter2-secret");
  });

  test("says in plain words when Naukri already showed the job as applied, or the user finished it in the tab", async () => {
    const { app, repo } = setup();
    const already = portalJob(repo, {
      state: "sent",
      apps: [{ status: "sent", payload: { url: NAUKRI_URL, mode: "assisted", outcome: "sent", alreadyApplied: true } }],
    });
    const byUser = portalJob(repo, {
      state: "sent",
      apps: [{ status: "sent", payload: { url: NAUKRI_URL, mode: "assisted", outcome: "sent", byUser: true } }],
    });
    const marked = portalJob(repo, {
      state: "sent",
      apps: [{ status: "sent", payload: { markedByUser: true } }],
    });
    expect(await (await req(app, `/jobs/${already.id}`)).text()).toMatch(/already (showed|shows)[^<]*applied/i);
    expect(await (await req(app, `/jobs/${byUser.id}`)).text()).toMatch(/finished[^<]*yourself|you finished/i);
    expect(await (await req(app, `/jobs/${marked.id}`)).text()).toContain("You marked this application as done yourself.");
  });

  test("escapes hostile labels, values, urls, outcomes and options", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "practiced",
      apps: [
        {
          status: "practiced",
          payload: {
            url: "javascript:alert(1)",
            mode: "<b>mode</b>",
            questions: [{ label: '<script>alert("q")</script>', kind: "<i>k</i>", required: true, options: ["<u>o</u>"] }],
            fills: [{ label: "<img src=x onerror=alert(2)>", value: '"><script>alert(3)</script>' }],
            outcome: "<s>done</s>",
            detail: "<em>detail</em>",
          },
          error: "<strong>err</strong>",
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    for (const raw of ["<script>alert", "<img src=x", "<b>mode</b>", "<i>k</i>", "<u>o</u>", "<s>done</s>", "<em>detail</em>", "<strong>err</strong>"]) {
      expect(html, raw).not.toContain(raw);
    }
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(&quot;q&quot;)&lt;/script&gt;");
  });

  test("a payload that is not JSON, or has odd shapes, still renders", async () => {
    const { app, repo } = setup();
    const broken = portalJob(repo, { state: "practiced", apps: [{ status: "practiced", payload: "oops" }] });
    const odd = portalJob(repo, {
      state: "practiced",
      apps: [{ status: "practiced", payload: { questions: [1, null, { label: 3 }, "x"], fills: "no", url: 5 } }],
    });
    expect((await req(app, `/jobs/${broken.id}`)).status).toBe(200);
    expect((await req(app, `/jobs/${odd.id}`)).status).toBe(200);
  });

  test("shows no question text that the page never sent: the job post stays out of portal rows", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "practiced",
      apps: [{ status: "practiced", payload: { url: NAUKRI_URL, mode: "practice", questions: [], outcome: "practiced" } }],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toMatch(/No questions were read/i);
  });
});

describe("portal channel: waiting for the extension", () => {
  const queue = (t: ReturnType<typeof setup>, jobId: number, mode: "practice" | "assisted" | "auto" = "assisted") =>
    t.tasks.create({ jobId, url: NAUKRI_URL, mode }, new Date());

  test("a queued task says it waits for the browser extension", async () => {
    const t = setup();
    const job = portalJob(t.repo, { state: "ready", reason: "portal_queued", portalMemo: { state: "ready", reason: "portal_queued" } });
    queue(t, job.id);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).toMatch(/Waiting for the browser extension/);
    expect(html).toMatch(/browser[^<]*open/i);
    expect(html).not.toContain("Finish the application in the Naukri tab");
  });

  test("a task the extension is working on says so", async () => {
    const t = setup();
    const job = portalJob(t.repo, { state: "ready", reason: "portal_queued", portalMemo: { state: "ready", reason: "portal_queued" } });
    queue(t, job.id, "auto");
    t.tasks.nextOpen(new Date(), 0);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).toMatch(/extension is working on this application/i);
  });

  test("an assisted task waiting for the user says: finish in the Naukri tab", async () => {
    const t = setup();
    const job = portalJob(t.repo, { state: "ready", reason: "portal_queued", portalMemo: { state: "ready", reason: "portal_queued" } });
    const task = queue(t, job.id);
    t.tasks.nextOpen(new Date(), 0);
    t.tasks.record(task.id, "waiting_for_user", new Date());
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).toContain("Finish the application in the Naukri tab JobAutomate opened.");
    expect(html).toMatch(/30 minutes/);
  });

  test("a closed task shows no waiting note", async () => {
    const t = setup();
    const job = portalJob(t.repo, { state: "sent", portalMemo: { state: "sent", reason: null } });
    const task = queue(t, job.id);
    t.tasks.close(task.id, "done", new Date());
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).not.toMatch(/Waiting for the browser extension|Finish the application in the Naukri tab/);
  });

  test("works without a task queue (portal not wired)", async () => {
    const t = setup({ noPortalTasks: true });
    const job = portalJob(t.repo, { state: "ready", reason: "portal_queued", portalMemo: { state: "ready", reason: "portal_queued" } });
    expect((await req(t.app, `/jobs/${job.id}`)).status).toBe(200);
  });
});

describe("portal channel: hand-off (needs_user)", () => {
  test("every portal reason gets its own exact help text in the hand-off box, never the fallback", async () => {
    const { app, repo } = setup();
    for (const code of PORTAL_CODES) {
      const help = portalHelp(code, "needs_user");
      expect(help, `${code} has an entry`).toBeDefined();
      const job = portalJob(repo, {
        state: "needs_user",
        reason: `portal: ${code}`,
        portalMemo: { state: "needs_user", reason: code },
      });
      const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
      expect(box, code).toContain(`<p>${escapeHtml(help ?? "")}</p>`);
      expect(box, code).not.toContain(escapeHtml(PORTAL_FALLBACK_HELP));
    }
  });

  test("a code the tool does not know gets the fallback sentence in the hand-off box", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_made_up",
      portalMemo: { state: "needs_user", reason: "portal_made_up" },
    });
    const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
    expect(box).toContain(`<p>${escapeHtml(PORTAL_FALLBACK_HELP)}</p>`);
  });

  test("known codes read as their own plain sentences (literal spot checks)", async () => {
    const { app, repo } = setup();
    const expected: [string, string][] = [
      ["portal_login_required", "Naukri wants you to log in first."],
      ["portal_unconfirmed", "did not see Naukri confirm the application"],
      ["portal_file_upload", "asks for a file upload"],
      ["portal_runner_error", "browser extension could not finish"],
    ];
    for (const [code, phrase] of expected) {
      const job = portalJob(repo, { state: "needs_user", reason: `portal: ${code}`, portalMemo: { state: "needs_user", reason: code } });
      const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
      expect(box, code).toContain(phrase);
    }
  });

  test("a timeout or restart reads differently when the user was the one waited for", () => {
    for (const code of ["portal_timeout", "portal_interrupted"]) {
      const waiting = portalHelp(code, "needs_user");
      const failed = portalHelp(code, "failed");
      expect(waiting, code).toContain("Naukri tab JobAutomate opened");
      expect(failed, code).toBeDefined();
      expect(failed, code).not.toBe(waiting);
    }
  });

  test("a failed job with a portal reason shows that code's exact help text on the page", async () => {
    const { app, repo } = setup();
    for (const code of PORTAL_CODES) {
      const help = portalHelp(code, "failed");
      expect(help, `${code} has an entry`).toBeDefined();
      const job = portalJob(repo, { state: "failed", reason: `portal: ${code}`, portalMemo: { state: "failed", reason: code } });
      const html = await (await req(app, `/jobs/${job.id}`)).text();
      expect(html, code).toContain(`<p>${escapeHtml(help ?? "")}</p>`);
    }
  });

  test("shows the Naukri page link, the answers given, and Mark as done, with no form screenshot talk", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_unknown_page",
      portalMemo: { state: "needs_user", reason: "portal_unknown_page" },
      apps: [
        {
          status: "failed",
          payload: {
            url: NAUKRI_URL,
            mode: "assisted",
            fills: [
              { label: "Notice period", value: "Immediate" },
              { label: "Naukri password", value: "hunter2-secret" },
            ],
            outcome: "stopped",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    const box = handoffBox(html);
    expect(box).toContain(`<a href="${NAUKRI_URL}" rel="noopener noreferrer" target="_blank">`);
    expect(html).toMatch(/<pre class="answers">[^<]*Notice period: Immediate[^<]*<\/pre>/);
    expect(html).not.toContain("hunter2-secret");
    expect(html).toContain(`<form method="post" action="/jobs/${job.id}/done">`);
    expect(box).not.toMatch(/screenshot/i);
  });

  test("a timed-out assisted wait says: finish in the Naukri tab, then Mark as done", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_timeout",
      portalMemo: { state: "needs_user", reason: "portal_timeout" },
    });
    const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
    expect(box).toContain("Finish the application in the Naukri tab JobAutomate opened");
    expect(box).toMatch(/Mark as done/);
  });

  test("a login wall offers the general Retry; other portal hand-offs do not", async () => {
    const { app, repo } = setup();
    const login = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_login_required",
      portalMemo: { state: "needs_user", reason: "portal_login_required" },
    });
    const html = await (await req(app, `/jobs/${login.id}`)).text();
    expect(html).toContain(`action="/jobs/${login.id}/retry"`);
    expect(handoffBox(html)).toMatch(/log in/i);
    expect(handoffBox(html)).toMatch(/never (types|sends|uses|stores)[^<]*password|password[^<]*never/i);

    const unknown = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_unknown_page",
      portalMemo: { state: "needs_user", reason: "portal_unknown_page" },
    });
    expect(await (await req(app, `/jobs/${unknown.id}`)).text()).not.toContain(`action="/jobs/${unknown.id}/retry"`);
  });

  test("the company-site hand-off points at the apply links of the job", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_company_site",
      portalMemo: { state: "needs_user", reason: "portal_company_site" },
    });
    const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
    expect(box).toMatch(/company'?s? (own )?(site|website)/i);
  });

  test("a form hand-off keeps its own link, answers and text when the portal did not hand over", async () => {
    const { app, repo } = setup();
    const FORM = "https://jobs.example.com/apply/1";
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "form: captcha",
      applyUrls: [FORM],
      pendingData: {
        kind: "channels",
        channels: { form: { state: "needs_user", reason: "captcha" }, portal: { state: "sent", reason: null, url: NAUKRI_URL } },
      },
    });
    const box = handoffBox(await (await req(app, `/jobs/${job.id}`)).text());
    expect(box).toContain(`href="${FORM}"`);
    expect(box).not.toContain(NAUKRI_URL);
    expect(box).toMatch(/captcha/i);
  });

  test("the Mark as done route records the portal application when the portal handed over", async () => {
    const { app, repo } = setup();
    const job = portalJob(repo, {
      state: "needs_user",
      reason: "portal: portal_unknown_page",
      portalMemo: { state: "needs_user", reason: "portal_unknown_page" },
    });
    const res = await post(app, `/jobs/${job.id}/done`);
    expect(res.status).toBe(302);
    expect(repo.get(job.id)?.state).toBe("sent");
    const rows = repo.applicationsFor(job.id).filter((a) => a.status === "sent");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "portal", target: NAUKRI_TARGET });
    expect(JSON.parse(rows[0]?.payloadJson ?? "")).toEqual({ markedByUser: true });
  });
});

describe("portal channel: Retry portal once", () => {
  const unconfirmed: PortalAppSeed = {
    status: "failed",
    payload: { taskId: 1, url: NAUKRI_URL, mode: "auto", fills: [], submitted: true, outcome: "unconfirmed" },
    error: "unconfirmed_submit",
  };
  const unconfirmedJob = (t: ReturnType<typeof setup>, apps: PortalAppSeed[] = [unconfirmed]) =>
    portalJob(t.repo, {
      state: "failed",
      reason: "portal: unconfirmed_submit",
      apps,
      portalMemo: { state: "failed", reason: "unconfirmed_submit" },
    });

  test("an unconfirmed portal submit offers Retry portal once and Mark as done, but no general Retry", async () => {
    const t = setup();
    const job = unconfirmedJob(t);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`<form method="post" action="/jobs/${job.id}/retry-portal">`);
    expect(html).toContain("Retry portal once");
    expect(html).toContain(`action="/jobs/${job.id}/done"`);
    expect(html).not.toContain(`action="/jobs/${job.id}/retry"`);
    expect(html).not.toContain("retry-form");
    // The help text speaks about Naukri, not about a form screenshot.
    expect(html).toMatch(/Applied jobs/i);
    expect(html).not.toMatch(/Check the screenshot/i);
  });

  test("the button queues one new task, once, and leaves the email and form channels alone", async () => {
    const t = setup();
    const job = unconfirmedJob(t);
    const res = await post(t.app, `/jobs/${job.id}/retry-portal`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/jobs/${job.id}`);

    expect(t.tasks.forJob(job.id)).toHaveLength(1);
    expect(t.tasks.forJob(job.id)[0]).toMatchObject({ status: "open", mode: "assisted", url: NAUKRI_URL });
    expect(t.sender.sent).toHaveLength(0);
    expect(repoRowsOf(t, job.id, "email")).toHaveLength(0);
    expect(t.repo.get(job.id)).toMatchObject({ state: "ready", reason: "portal_queued" });

    // The retry is used up: no button, and the route refuses.
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-portal");
    expect((await post(t.app, `/jobs/${job.id}/retry-portal`)).status).toBe(400);
    expect(t.tasks.forJob(job.id)).toHaveLength(1);
  });

  test("after the one retry ended unconfirmed again, the button stays gone", async () => {
    const t = setup();
    const retried: PortalAppSeed = { ...unconfirmed, payload: { ...(unconfirmed.payload as object), retryTaskId: 5 } };
    const job = unconfirmedJob(t, [retried]);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-portal");
    expect((await post(t.app, `/jobs/${job.id}/retry-portal`)).status).toBe(400);
    expect(t.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("while practice mode is on, the button is hidden, explained and refused", async () => {
    const t = setup({ settings: { practiceMode: true } });
    const job = unconfirmedJob(t);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-portal");
    expect(html).toMatch(/Retry portal once[^<]*practice mode/i);
    const res = await post(t.app, `/jobs/${job.id}/retry-portal`);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/practice mode/i);
    expect(t.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("with portal apply switched off, the button is hidden, explained and refused", async () => {
    const t = setup({ settings: { portalApplyMode: "off" } });
    const job = unconfirmedJob(t);
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-portal");
    expect(html).toMatch(/Retry portal once[^<]*Setup/i);
    const res = await post(t.app, `/jobs/${job.id}/retry-portal`);
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/Setup/);
    expect(t.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("other failures and states have no Retry portal once", async () => {
    const t = setup();
    const timedOut = portalJob(t.repo, { state: "failed", reason: "portal: portal_timeout", portalMemo: { state: "failed", reason: "portal_timeout" } });
    const waiting = portalJob(t.repo, { state: "needs_user", reason: "portal: portal_unknown_page", portalMemo: { state: "needs_user", reason: "portal_unknown_page" } });
    const sent = portalJob(t.repo, { state: "sent", portalMemo: { state: "sent", reason: null } });
    for (const job of [timedOut, waiting, sent]) {
      expect(await (await req(t.app, `/jobs/${job.id}`)).text(), String(job.id)).not.toContain("retry-portal");
      expect((await post(t.app, `/jobs/${job.id}/retry-portal`)).status).toBe(400);
    }
    expect(t.tasks.forJob(timedOut.id)).toHaveLength(0);
    // A timed-out task is a plain failure: the general Retry queues it again.
    expect(await (await req(t.app, `/jobs/${timedOut.id}`)).text()).toContain(`action="/jobs/${timedOut.id}/retry"`);
  });

  test("an unknown job is 404, GET is not allowed, and a foreign Origin is refused", async () => {
    const t = setup();
    expect((await post(t.app, "/jobs/999/retry-portal")).status).toBe(404);
    expect((await post(t.app, "/jobs/abc/retry-portal")).status).toBe(404);
    const job = unconfirmedJob(t);
    expect((await req(t.app, `/jobs/${job.id}/retry-portal`)).status).toBe(404);
    const res = await post(t.app, `/jobs/${job.id}/retry-portal`, { origin: "http://evil.example.com" });
    expect(res.status).toBe(403);
    expect(t.tasks.forJob(job.id)).toHaveLength(0);
  });

  test("a job with both a failed form and a failed portal shows both retry buttons that apply", async () => {
    const t = setup();
    const FORM = "https://jobs.example.com/apply/1";
    const job = portalJob(t.repo, {
      state: "failed",
      reason: "form: unconfirmed_submit; portal: unconfirmed_submit",
      applyUrls: [FORM],
      apps: [unconfirmed],
      pendingData: {
        kind: "channels",
        channels: {
          form: { state: "failed", reason: "unconfirmed_submit" },
          portal: { state: "failed", reason: "unconfirmed_submit", url: NAUKRI_URL },
        },
      },
    });
    t.repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: FORM,
      status: "failed",
      payloadJson: JSON.stringify({ url: FORM, fills: [], outcome: "unconfirmed" }),
      error: null,
    });
    const html = await (await req(t.app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`action="/jobs/${job.id}/retry-portal"`);
    expect(html).toContain(`action="/jobs/${job.id}/retry-form"`);
  });
});

function repoRowsOf(t: ReturnType<typeof setup>, jobId: number, channel: string) {
  return t.repo.applicationsFor(jobId).filter((a) => a.channel === channel);
}
