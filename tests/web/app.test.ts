import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { SetupRequiredError, type Ai, type EmailDraft, type FormAnswers, type Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import { EmailSendError, type EmailSender, type OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import { NO_RESUME_QUESTION, processJob, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { createApp, runDailySweep } from "../../src/web/app.js";

const API_KEY = "sk-ant-test-1234567890";
const APP_PASSWORD = "abcd efgh ijkl mnop";
const HOST = "127.0.0.1:4477";
const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com.";
const PDF_MIME = "application/pdf";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeAi implements Ai {
  triageCalls = 0;
  triageResult: Triage;
  draftResult: EmailDraft = {
    subject: "Application for React Developer",
    body: "Hello, I would like to apply for the React Developer role.",
    factsUsed: [],
    unknownQuestion: null,
  };

  constructor(triage: Triage) {
    this.triageResult = triage;
  }

  async triage(): Promise<Triage> {
    this.triageCalls += 1;
    return this.triageResult;
  }

  async writeEmail(): Promise<EmailDraft> {
    return this.draftResult;
  }

  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];

  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: `<msg-${this.sent.length}@test>` };
  }
}

function baseTriage(overrides: Partial<Triage> = {}): Triage {
  return {
    company: "Acme",
    role: "React Developer",
    location: "Pune",
    isRemote: false,
    contactEmails: ["hr@acme.com"],
    applyUrls: [],
    requirements: ["React"],
    fitScore: 90,
    fitReason: "Strong match",
    resumeId: null,
    postText: POST,
    ...overrides,
  };
}

const SECRETS: Secrets = { anthropicApiKey: API_KEY, gmailAddress: "me@gmail.com", gmailAppPassword: APP_PASSWORD };

type Opts = {
  secrets?: boolean;
  profile?: boolean;
  resume?: boolean;
  settings?: Partial<Settings>;
};

function setup(opts: Opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-web-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  if (opts.secrets !== false) saveSecrets(paths, SECRETS);
  if (opts.profile !== false) saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  if (opts.resume !== false && opts.profile !== false) addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  saveSettings(paths, { ...DEFAULT_SETTINGS, practiceMode: true, ...opts.settings });

  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi(baseTriage());
  const sender = new FakeSender();
  const fetched: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    fetched.push(String(url));
    throw new Error("no network in tests");
  };
  const changed: Secrets[] = [];
  const deps: PipelineDeps & { fetchFn: FetchFn; onSecretsChanged(s: Secrets): void; allowedHosts: string[] } = {
    repo,
    ai,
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
    fetchFn,
    onSecretsChanged: (s) => changed.push(s),
    allowedHosts: [HOST, "localhost:4477"],
  };
  const app = createApp(deps);
  return { app, deps, paths, repo, ai, sender, fetched, changed };
}

function req(app: ReturnType<typeof createApp>, url: string, init: RequestInit = {}, host: string = HOST) {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", host);
  return app.request(`http://${host}${url}`, { ...init, headers });
}

function formBody(fields: Record<string, string | string[]>): { body: string; headers: Record<string, string> } {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    for (const item of Array.isArray(v) ? v : [v]) params.append(k, item);
  }
  return { body: params.toString(), headers: { "content-type": "application/x-www-form-urlencoded" } };
}

function post(app: ReturnType<typeof createApp>, url: string, fields: Record<string, string | string[]>, extra: Record<string, string> = {}) {
  const { body, headers } = formBody(fields);
  return req(app, url, { method: "POST", body, headers: { ...headers, ...extra } });
}

function multipart(fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  return form;
}

const VALID_SETUP: Record<string, string | string[]> = {
  anthropicApiKey: API_KEY,
  gmailAddress: "me@gmail.com",
  gmailAppPassword: APP_PASSWORD,
  fullName: "Test User",
  email: "me@gmail.com",
  phone: "123",
  location: "Pune",
  summary: "Developer",
  skills: "React, TypeScript",
  fitThreshold: "60",
  dailyEmailCap: "20",
};

describe("routing and setup", () => {
  test("GET / redirects to /setup when not configured", async () => {
    const { app } = setup({ secrets: false, profile: false });
    const res = await req(app, "/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/setup");
  });

  test("GET / redirects to /jobs when configured", async () => {
    const { app } = setup();
    const res = await req(app, "/");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/jobs");
  });

  test("POST /setup saves secrets and never renders the api key back", async () => {
    const { app, paths, changed } = setup({ secrets: false, profile: false });
    const res = await post(app, "/setup", VALID_SETUP);
    expect(res.status).toBe(302);
    expect(res.headers.get("location") ?? "").not.toContain("sk-ant");
    expect(loadSecrets(paths)).toEqual(SECRETS);
    expect(changed).toEqual([SECRETS]);

    const html = await (await req(app, "/setup")).text();
    expect(html).not.toContain("sk-ant-test");
    expect(html).not.toContain(APP_PASSWORD);
    expect(html).toContain('type="password"');
    expect(html).toContain("me@gmail.com");
  });

  test("a blank secret field keeps the stored value", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "" });
    expect(res.status).toBe(302);
    expect(loadSecrets(paths)).toEqual(SECRETS);
  });

  test("a new secret value replaces the stored one", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "sk-ant-new", gmailAppPassword: "" });
    expect(loadSecrets(paths)?.anthropicApiKey).toBe("sk-ant-new");
    expect(loadSecrets(paths)?.gmailAppPassword).toBe(APP_PASSWORD);
  });

  test("POST /setup with invalid input re-renders field errors and does not leak secrets or save", async () => {
    const { app, paths } = setup({ secrets: false, profile: false });
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      gmailAddress: "not-an-email",
      email: "also-bad",
      fitThreshold: "250",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    // One rendered message per invalid field (the CSS rule ".error" alone must not satisfy this).
    expect(html.match(/<div class="error">/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(html).not.toContain("sk-ant-test");
    expect(html).not.toContain(APP_PASSWORD);
    expect(loadSecrets(paths)).toBeNull();
    expect(loadProfile(paths)).toBeNull();
  });

  test("POST /setup saves profile groups, skills, answers and settings", async () => {
    const { app, paths } = setup({ secrets: false, profile: false });
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      practiceMode: "on",
      eduDegree: ["B.Tech", ""],
      eduField: ["CS", ""],
      eduInstitution: ["COEP", ""],
      eduStartYear: ["2016", ""],
      eduEndYear: ["2020", ""],
      eduScore: ["8.1", ""],
      expCompany: ["Acme", ""],
      expTitle: ["Dev", ""],
      expStart: ["2020-07", ""],
      expEnd: ["", ""],
      expHighlights: ["Built things\nShipped things", ""],
      answerKey: ["notice period", "expected ctc", ""],
      answerValue: ["30 days", "12 LPA", ""],
      dailyEmailCap: "5",
      fitThreshold: "70",
    });
    expect(res.status).toBe(302);
    const profile = loadProfile(paths);
    expect(profile?.skills).toEqual(["React", "TypeScript"]);
    expect(profile?.education).toEqual([
      { degree: "B.Tech", field: "CS", institution: "COEP", startYear: 2016, endYear: 2020, score: "8.1" },
    ]);
    expect(profile?.experience).toEqual([
      { company: "Acme", title: "Dev", start: "2020-07", highlights: ["Built things", "Shipped things"] },
    ]);
    expect(profile?.answers).toEqual({ "notice period": "30 days", "expected ctc": "12 LPA" });
    expect(loadSettings(paths)).toMatchObject({ practiceMode: true, fitThreshold: 70, dailyCaps: { email: 5 } });
  });

  test("setup keeps existing resumes and the settings models", async () => {
    const { app, paths } = setup();
    const before = loadProfile(paths)?.resumes;
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "" });
    expect(loadProfile(paths)?.resumes).toEqual(before);
    expect(loadSettings(paths).models).toEqual(DEFAULT_SETTINGS.models);
    // Unchecked checkbox means practice mode off.
    expect(loadSettings(paths).practiceMode).toBe(false);
  });

  test("setup page shows the form-channel settings with their defaults", async () => {
    const { app } = setup();
    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/name="dailyFormCap"[^>]*value="15"/);
    expect(html).toMatch(/<input[^>]*name="allowAccountCreation"(?![^>]*checked)[^>]*>/);
    expect(html).toMatch(/<input[^>]*name="browserHeadless"(?![^>]*checked)[^>]*>/);
  });

  test("POST /setup saves the form cap, account creation and headless settings", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      anthropicApiKey: "",
      gmailAppPassword: "",
      dailyFormCap: "7",
      allowAccountCreation: "on",
      browserHeadless: "on",
    });
    expect(res.status).toBe(302);
    expect(loadSettings(paths)).toMatchObject({
      dailyCaps: { email: 20, form: 7 },
      allowAccountCreation: true,
      browserHeadless: true,
    });

    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/name="dailyFormCap"[^>]*value="7"/);
    expect(html).toMatch(/<input[^>]*name="allowAccountCreation"[^>]*checked/);
    expect(html).toMatch(/<input[^>]*name="browserHeadless"[^>]*checked/);

    // Unchecked boxes turn the options off again.
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "", dailyFormCap: "7" });
    expect(loadSettings(paths)).toMatchObject({ allowAccountCreation: false, browserHeadless: false });
  });

  test("POST /setup rejects an invalid form cap with a field error and saves nothing", async () => {
    const { app, paths } = setup();
    const before = loadSettings(paths);
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      anthropicApiKey: "",
      gmailAppPassword: "",
      dailyFormCap: "-3",
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html.match(/<div class="error">/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(loadSettings(paths)).toEqual(before);
  });

  test("setup page escapes stored profile text", async () => {
    const { app, paths } = setup();
    saveProfile(paths, { ...(loadProfile(paths) ?? emptyProfile()), summary: "<script>alert(1)</script>" });
    const html = await (await req(app, "/setup")).text();
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("resumes", () => {
  test("POST /resumes stores a PDF", async () => {
    const { app, paths } = setup({ resume: false });
    const file = new File([new Uint8Array([37, 80, 68, 70])], "my cv.pdf", { type: PDF_MIME });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "Backend", file }) });
    expect(res.status).toBe(302);
    const resumes = loadProfile(paths)?.resumes ?? [];
    expect(resumes).toHaveLength(1);
    expect(resumes[0]?.label).toBe("Backend");
  });

  test("POST /resumes accepts DOCX", async () => {
    const { app, paths } = setup({ resume: false });
    const file = new File([new Uint8Array([1])], "cv.docx", { type: DOCX_MIME });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "Docx", file }) });
    expect(res.status).toBe(302);
    expect(loadProfile(paths)?.resumes).toHaveLength(1);
  });

  test("POST /resumes rejects a wrong extension", async () => {
    const { app, paths } = setup({ resume: false });
    const file = new File([new Uint8Array([1])], "cv.exe", { type: PDF_MIME });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "X", file }) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("PDF or DOCX");
    expect(loadProfile(paths)?.resumes).toHaveLength(0);
  });

  test("POST /resumes rejects a wrong mime type", async () => {
    const { app, paths } = setup({ resume: false });
    const file = new File([new Uint8Array([1])], "cv.pdf", { type: "text/html" });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "X", file }) });
    expect(res.status).toBe(400);
    expect(loadProfile(paths)?.resumes).toHaveLength(0);
  });

  test("POST /resumes rejects files over 5 MB", async () => {
    const { app, paths } = setup({ resume: false });
    const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "cv.pdf", { type: PDF_MIME });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "Big", file }) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("5 MB");
    expect(loadProfile(paths)?.resumes).toHaveLength(0);
  });

  test("POST /resumes without a file is rejected", async () => {
    const { app } = setup({ resume: false });
    const res = await req(app, "/resumes", { method: "POST", body: multipart({ label: "None" }) });
    expect(res.status).toBe(400);
  });

  test("POST /resumes/:id/delete removes the resume and its file", async () => {
    const { app, paths } = setup();
    const resume = loadProfile(paths)?.resumes[0];
    expect(resume).toBeDefined();
    const id = resume?.id ?? "";
    const res = await req(app, `/resumes/${id}/delete`, { method: "POST" });
    expect(res.status).toBe(302);
    expect(loadProfile(paths)?.resumes).toHaveLength(0);
    expect(fs.readdirSync(paths.resumesDir)).toHaveLength(0);
  });

  test("POST /resumes/:id/delete for an unknown id is 404", async () => {
    const { app } = setup();
    const res = await req(app, "/resumes/nope/delete", { method: "POST" });
    expect(res.status).toBe(404);
  });
});

describe("jobs", () => {
  test("POST /jobs with a LinkedIn URL shows the paste-text message", async () => {
    const { app, ai, fetched, repo } = setup();
    const res = await post(app, "/jobs", { text: "https://www.linkedin.com/jobs/view/123" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("LinkedIn links can&#39;t be opened by the tool. Paste the post text or upload a screenshot.");
    expect(fetched).toEqual([]);
    expect(ai.triageCalls).toBe(0);
    expect(repo.list()).toHaveLength(0);
  });

  test("POST /jobs with empty input shows the friendly intake message", async () => {
    const { app } = setup();
    const res = await post(app, "/jobs", { text: "   " });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Nothing to read");
  });

  test("POST /jobs with a very long post shows the friendly message and creates no job", async () => {
    const { app, ai, repo } = setup();
    const res = await post(app, "/jobs", { text: "a".repeat(50_001) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This post is very long. Paste only the job description.");
    expect(ai.triageCalls).toBe(0);
    expect(repo.list()).toHaveLength(0);
  });

  test("POST /jobs runs the pipeline and redirects to the job page", async () => {
    const { app, repo, ai } = setup();
    const res = await post(app, "/jobs", { text: POST });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toMatch(/^\/jobs\/\d+$/);
    expect(ai.triageCalls).toBe(1);
    expect(repo.list()[0]?.state).toBe("practiced");

    const html = await (await req(app, location)).text();
    expect(html).toContain("hr@acme.com");
    expect(html).toContain("Application for React Developer");
    expect(html).toContain("Hello, I would like to apply");
    expect(html).toContain("General");
  });

  test("POST /jobs accepts a screenshot upload", async () => {
    const { app, repo } = setup();
    const file = new File([new Uint8Array([1, 2, 3])], "post.png", { type: "image/png" });
    const res = await req(app, "/jobs", { method: "POST", body: multipart({ text: "", screenshot: file }) });
    expect(res.status).toBe(302);
    expect(repo.list()[0]?.sourceKind).toBe("image");
  });

  test("POST /jobs rejects a non-image screenshot type", async () => {
    const { app, repo } = setup();
    const file = new File([new Uint8Array([1, 2, 3])], "post.gif", { type: "image/gif" });
    const res = await req(app, "/jobs", { method: "POST", body: multipart({ text: "", screenshot: file }) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not supported");
    expect(repo.list()).toHaveLength(0);
  });

  test("POST /jobs rejects a screenshot over 5 MB", async () => {
    const { app, repo } = setup();
    const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "post.png", { type: "image/png" });
    const res = await req(app, "/jobs", { method: "POST", body: multipart({ text: "", screenshot: file }) });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("5 MB");
    expect(repo.list()).toHaveLength(0);
  });

  test("GET /jobs lists jobs newest first with escaped text", async () => {
    const { app, ai } = setup();
    ai.triageResult = baseTriage({ company: "<b>Evil</b>", role: "First", contactEmails: [], applyUrls: ["https://x.test"] });
    await post(app, "/jobs", { text: "first post text" });
    ai.triageResult = baseTriage({ company: "Zed", role: "Second", contactEmails: [], applyUrls: ["https://y.test"] });
    await post(app, "/jobs", { text: "second post text" });

    const html = await (await req(app, "/jobs")).text();
    expect(html).not.toContain("<b>Evil</b>");
    expect(html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(html.indexOf("Second")).toBeLessThan(html.indexOf("First"));
    expect(html).toContain("/jobs/2");
    expect(html).toContain('<textarea name="text"');
    expect(html).toContain('type="file"');
  });

  test("GET /jobs/:id for an unknown job is 404", async () => {
    const { app } = setup();
    const res = await req(app, "/jobs/999");
    expect(res.status).toBe(404);
  });

  test("GET /jobs/abc is 404", async () => {
    const { app } = setup();
    const res = await req(app, "/jobs/abc");
    expect(res.status).toBe(404);
  });
});

describe("security headers", () => {
  const EXPECTED: Record<string, string> = {
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };

  test("every page carries the CSP, framing, sniffing and referrer headers", async () => {
    const { app } = setup();
    await post(app, "/jobs", { text: POST });
    for (const url of ["/jobs", "/setup", "/jobs/1", "/jobs/999"]) {
      const res = await req(app, url);
      for (const [name, value] of Object.entries(EXPECTED)) {
        expect(res.headers.get(name), `${url} ${name}`).toBe(value);
      }
    }
  });

  test("redirects and rejected requests carry them as well", async () => {
    const { app } = setup();
    const redirect = await post(app, "/jobs", { text: POST });
    const wrongHost = await req(app, "/jobs", {}, "evil.example");
    expect(wrongHost.status).toBe(403);
    for (const res of [redirect, wrongHost]) {
      for (const [name, value] of Object.entries(EXPECTED)) expect(res.headers.get(name)).toBe(value);
    }
  });

  test("hostile text from the post and the AI is escaped on the job page", async () => {
    const { app, ai } = setup();
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
    ai.triageResult = baseTriage({
      company: evil,
      role: evil,
      fitReason: evil,
      requirements: [evil],
      contactEmails: ["hr@acme.com"],
      applyUrls: ["javascript:alert(3)"],
    });
    ai.draftResult = { subject: evil, body: evil, factsUsed: [], unknownQuestion: null };
    const created = await post(app, "/jobs", { text: `${POST} ${evil}` });
    const html = await (await req(app, created.headers.get("location") ?? "")).text();

    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("needs input", () => {
  test("POST /jobs/:id/answer resumes a needs_input job", async () => {
    const { app, ai, repo, paths } = setup();
    ai.draftResult = { subject: "s", body: "b", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.state).toBe("needs_input");

    const page = await (await req(app, location)).text();
    expect(page).toContain("What is your notice period?");
    expect(page).toContain(`/jobs/${id}/answer`);

    ai.draftResult = { subject: "Hello", body: "Notice period is 30 days.", factsUsed: [], unknownQuestion: null };
    const res = await post(app, `/jobs/${id}/answer`, { answer: "30 days" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/jobs/${id}`);
    expect(repo.get(id)?.state).toBe("practiced");
    expect(loadProfile(paths)?.answers["what is your notice period?"]).toBe("30 days");
  });

  test("a fact-check question shows the draft sentence (escaped) and a yes answer confirms the claim", async () => {
    const { app, ai, repo, paths } = setup();
    ai.draftResult = {
      subject: "Hello",
      body: "I have 7 <b>years</b> of React experience.",
      factsUsed: [],
      unknownQuestion: null,
    };
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.state).toBe("needs_input");

    const page = await (await req(app, location)).text();
    expect(page).toContain("Please confirm these claims from the draft email:");
    expect(page).toContain("&quot;I have 7 &lt;b&gt;years&lt;/b&gt; of React experience.&quot; (7)");
    expect(page).not.toContain("<b>years</b>");
    expect(page).toContain('class="question"');
    expect(page).toContain("Type yes");

    const res = await post(app, `/jobs/${id}/answer`, { answer: "yes" });
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("practiced");
    expect(Object.values(loadProfile(paths)?.answers ?? {})).toEqual(["Confirmed: 7"]);
  });

  test("a screenshot job asks the user to confirm the address before a real send", async () => {
    const { app, repo, sender } = setup({ settings: { practiceMode: false } });
    const file = new File([new Uint8Array([1, 2, 3])], "post.png", { type: "image/png" });
    const created = await req(app, "/jobs", { method: "POST", body: multipart({ text: "", screenshot: file }) });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.state).toBe("needs_input");

    const page = await (await req(app, location)).text();
    expect(page).toContain("Confirm the email address(es) read from the screenshot: hr@acme.com");
    expect(page).toContain("matches the screenshot exactly");
    expect(sender.sent).toHaveLength(0);

    await post(app, `/jobs/${id}/answer`, { answer: "yes" });
    expect(repo.get(id)?.state).toBe("sent");
    expect(sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
  });

  test("a job that failed the fact check three times shows its reason and no retry button", async () => {
    const { app, ai, repo } = setup();
    ai.draftResult = { subject: "Hello", body: "I have 7 years of React.", factsUsed: [], unknownQuestion: null };
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    await post(app, `/jobs/${id}/answer`, { answer: "no" });
    await post(app, `/jobs/${id}/answer`, { answer: "no" });
    expect(repo.get(id)).toMatchObject({ state: "failed", reason: "fact_check_unresolved" });

    const page = await (await req(app, location)).text();
    expect(page).toContain("fact_check_unresolved");
    expect(page).not.toContain(`/jobs/${id}/retry`);
  });

  test("a missing-resume question shows a /setup link and Retry instead of an answer form", async () => {
    const { app, ai, repo, paths } = setup({ resume: false });
    expect(ai).toBeDefined();
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.pendingQuestion).toBe(NO_RESUME_QUESTION);

    const page = await (await req(app, location)).text();
    expect(page).toContain('href="/setup"');
    expect(page).toContain("Retry");
    expect(page).not.toContain('name="answer"');

    addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
    const res = await post(app, `/jobs/${id}/answer`, { answer: "" });
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("practiced");
    expect(loadProfile(paths)?.answers[NO_RESUME_QUESTION.toLowerCase()]).toBeUndefined();
  });

  test("answering a job that is not waiting is a 400, not a crash", async () => {
    const { app } = setup();
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const res = await post(app, `${location}/answer`, { answer: "x" });
    expect(res.status).toBe(400);
  });
});

describe("failed jobs", () => {
  test("a failed job shows its reason and a retry button that works", async () => {
    const { app, deps, repo, sender } = setup({ settings: { practiceMode: false } });
    const failing: EmailSender = {
      send: async () => {
        throw new EmailSendError("auth", "Gmail rejected the login.");
      },
    };
    const failApp = createApp({ ...deps, sender: failing });
    const created = await post(failApp, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.state).toBe("failed");

    const page = await (await req(failApp, location)).text();
    expect(page).toContain("Gmail rejected the login.");
    expect(page).toContain(`/jobs/${id}/retry`);

    // Same repo, healthy sender.
    const res = await post(app, `/jobs/${id}/retry`, {});
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("sent");
    expect(sender.sent).toHaveLength(1);
  });

  test("retrying a screenshot job that failed before triage shows the re-upload message, not a 500", async () => {
    const { app, deps, repo } = setup();
    const failingAi: Ai = {
      triage: async () => {
        throw new TypeError("outage");
      },
      writeEmail: async () => {
        throw new TypeError("outage");
      },
      answerFormFields: async () => {
        throw new TypeError("outage");
      },
    };
    const file = new File([new Uint8Array([1, 2, 3])], "post.png", { type: "image/png" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const created = await req(createApp({ ...deps, ai: failingAi }), "/jobs", {
      method: "POST",
      body: multipart({ text: "", screenshot: file }),
    });
    const location = created.headers.get("location") ?? "";
    expect(repo.get(Number(location.split("/").pop()))?.state).toBe("failed");

    const res = await post(app, `${location}/retry`, {});
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Re-upload the screenshot");
    logged.mockRestore();
  });

  test("a text job that failed before triage can be retried from the job page", async () => {
    const { app, deps, repo } = setup();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingAi: Ai = {
      triage: async () => {
        throw new SetupRequiredError();
      },
      writeEmail: async () => {
        throw new SetupRequiredError();
      },
      answerFormFields: async () => {
        throw new SetupRequiredError();
      },
    };
    const created = await post(createApp({ ...deps, ai: failingAi }), "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)).toMatchObject({ state: "failed", reason: "Finish setup first." });

    const res = await post(app, `${location}/retry`, {});
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("practiced");
    logged.mockRestore();
  });

  test("a practised job shows Send for real only while practice mode is off, and the button sends it", async () => {
    const { app, paths, repo, sender } = setup({ settings: { practiceMode: true } });
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    expect(repo.get(id)?.state).toBe("practiced");

    const whilePractising = await (await req(app, location)).text();
    expect(whilePractising).not.toContain("Send for real");
    expect((await post(app, `${location}/retry`, {})).status).toBe(400);

    saveSettings(paths, { ...loadSettings(paths), practiceMode: false });
    const page = await (await req(app, location)).text();
    expect(page).toContain("Send for real");
    expect(page).toContain(`/jobs/${id}/retry`);

    const res = await post(app, `${location}/retry`, {});
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("sent");
    expect(sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
  });

  test("retrying a job that cannot be retried is a 400", async () => {
    const { app } = setup();
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const res = await post(app, `${location}/retry`, {});
    expect(res.status).toBe(400);
  });
});

describe("runDailySweep", () => {
  test("runDailySweep retries daily_cap jobs", async () => {
    const { deps, repo, sender } = setup({ settings: { practiceMode: false, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 0 } } });
    const job = repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
    await processJob(job.id, { kind: "text", text: POST, url: null }, deps);
    expect(repo.get(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });
    expect(sender.sent).toHaveLength(0);

    // Cap still 0: the sweep tries but the pipeline parks the job again.
    expect(await runDailySweep(deps)).toBe(1);
    expect(repo.get(job.id)).toMatchObject({ state: "ready", reason: "daily_cap" });

    saveSettings(deps.paths, { ...DEFAULT_SETTINGS, practiceMode: false, dailyCaps: { ...DEFAULT_SETTINGS.dailyCaps, email: 5 } });
    expect(await runDailySweep(deps)).toBe(1);
    expect(repo.get(job.id)?.state).toBe("sent");
    expect(sender.sent).toHaveLength(1);

    expect(await runDailySweep(deps)).toBe(0);
  });

  test("runDailySweep ignores other ready jobs", async () => {
    const { deps, repo } = setup();
    const job = repo.insertJob({ sourceKind: "text", sourceText: "x", sourceUrl: null });
    repo.update(job.id, { state: "ready", reason: "career_form_pending" });
    expect(await runDailySweep(deps)).toBe(0);
  });
});

describe("security", () => {
  test("server only accepts requests to the allowed host headers", async () => {
    const { app } = setup();
    const bad = await req(app, "/jobs", {}, "evil.example.com");
    expect(bad.status).toBe(403);
    const badPort = await req(app, "/jobs", {}, "127.0.0.1:9999");
    expect(badPort.status).toBe(403);
    const ok = await req(app, "/jobs", {}, "localhost:4477");
    expect(ok.status).toBe(200);
    const ok2 = await req(app, "/jobs");
    expect(ok2.status).toBe(200);
  });

  test("POST with a foreign Origin header is rejected", async () => {
    const { app, repo } = setup();
    const res = await post(app, "/jobs", { text: POST }, { origin: "http://evil.example.com" });
    expect(res.status).toBe(403);
    expect(repo.list()).toHaveLength(0);
  });

  test("POST with an allowed Origin header works", async () => {
    const { app, repo } = setup();
    const res = await post(app, "/jobs", { text: POST }, { origin: `http://${HOST}` });
    expect(res.status).toBe(302);
    expect(repo.list()).toHaveLength(1);
  });

  test("state-changing routes are POST only", async () => {
    const { app } = setup();
    for (const url of ["/resumes", "/resumes/x/delete", "/jobs/1/answer", "/jobs/1/retry"]) {
      const res = await req(app, url);
      expect(res.status).toBe(404);
    }
  });

  test("the api key and app password never appear in any page", async () => {
    const { app } = setup();
    await post(app, "/jobs", { text: POST });
    for (const url of ["/setup", "/jobs", "/jobs/1"]) {
      const html = await (await req(app, url)).text();
      expect(html).not.toContain(API_KEY);
      expect(html).not.toContain(APP_PASSWORD);
    }
  });
});
