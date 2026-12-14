import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ClaudeCodeCheck, ClaudeCodeChecker } from "../../src/ai/claudeCode/check.js";
import { SetupRequiredError, type Ai, type EmailDraft, type FormAnswers, type Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import { EmailSendError, type EmailSender, type OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { getPairingCode } from "../../src/telegram/pairing.js";
import { createTelegramState } from "../../src/telegram/state.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo, makeDedupKey, type JobRow } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import { NO_RESUME_QUESTION, processJob, type PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { addResume, loadProfile, saveProfile } from "../../src/profile/store.js";
import { SearchRepo } from "../../src/search/repo.js";
import type { SearchScheduler } from "../../src/search/scheduler.js";
import type { Listing } from "../../src/search/types.js";
import { createApp, runDailySweep } from "../../src/web/app.js";
import { foundViaLine } from "../../src/web/views.js";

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
  /** Passes the auto search repo and an idle scheduler to the app. */
  search?: boolean;
  /** The Claude Code check the setup page runs. */
  checker?: ClaudeCodeChecker;
};

function setup(opts: Opts = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-web-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  if (opts.secrets !== false) saveSecrets(paths, SECRETS);
  if (opts.profile !== false) saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  if (opts.resume !== false && opts.profile !== false) addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
  saveSettings(paths, { ...DEFAULT_SETTINGS, practiceMode: true, ...opts.settings });

  const db = openDb(":memory:");
  const repo = new JobRepo(db);
  const searchRepo = new SearchRepo(db);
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
    ...(opts.checker ? { claudeCodeCheck: opts.checker } : {}),
  };
  const app = createApp(opts.search ? { ...deps, searchHits: searchRepo, search: { repo: searchRepo, scheduler: idleScheduler } } : deps);
  return { app, deps, paths, repo, searchRepo, ai, sender, fetched, changed };
}

const idleScheduler: SearchScheduler = {
  start: () => {},
  runNow: async () => null,
  stop: async () => {},
  isRunning: () => false,
};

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

/** Posts an answer the way the job page does: with the question it showed as a hidden field. */
function answerForm(app: ReturnType<typeof createApp>, id: number, answer: string, expectedQuestion: string) {
  return post(app, `/jobs/${id}/answer`, { answer, expectedQuestion });
}

/** The same, for the question the job is parked on right now. */
function answerNow(app: ReturnType<typeof createApp>, repo: JobRepo, id: number, answer: string) {
  return answerForm(app, id, answer, repo.get(id)?.pendingQuestion ?? "");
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

const BOT_TOKEN = "123456789:AAH-bot_token_value-XYZ";

describe("Claude subscription tokens", () => {
  const TOKEN_A = "sk-ant-oat01-TOKEN_A-value";
  const TOKEN_B = "sk-ant-oat01-TOKEN_B-value";

  test("tokens are saved in order, deduplicated, counted on the page and never rendered", async () => {
    const { app, paths, changed } = setup();
    const res = await post(app, "/setup", { ...VALID_SETUP, claudeSubscriptionTokens: `${TOKEN_A}\r\n\n ${TOKEN_B} \n${TOKEN_A}` });
    expect(res.status).toBe(302);
    expect(loadSecrets(paths)?.claudeSubscriptionTokens).toEqual([TOKEN_A, TOKEN_B]);
    expect(changed.at(-1)?.claudeSubscriptionTokens).toEqual([TOKEN_A, TOKEN_B]);

    const html = await (await req(app, "/setup")).text();
    expect(html).toContain("Claude subscription tokens (optional, one per line)");
    expect(html).toContain("2 tokens saved");
    expect(html).toContain("Remove the saved tokens");
    for (const fragment of ["TOKEN_A", "TOKEN_B"]) expect(html).not.toContain(fragment);
    expect(html).toMatch(/<textarea[^>]*name="claudeSubscriptionTokens"[^>]*><\/textarea>/);
  });

  test("a blank box keeps the saved tokens, new lines replace them, and the remove box clears them", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, claudeSubscriptionTokens: `${TOKEN_A}\n${TOKEN_B}` });
    await post(app, "/setup", { ...VALID_SETUP, claudeSubscriptionTokens: " \n" });
    expect(loadSecrets(paths)?.claudeSubscriptionTokens).toEqual([TOKEN_A, TOKEN_B]);
    await post(app, "/setup", { ...VALID_SETUP, claudeSubscriptionTokens: TOKEN_B });
    expect(loadSecrets(paths)?.claudeSubscriptionTokens).toEqual([TOKEN_B]);
    await post(app, "/setup", { ...VALID_SETUP, removeClaudeSubscriptionTokens: "on" });
    expect(loadSecrets(paths)?.claudeSubscriptionTokens).toBeUndefined();
  });

  test("a line that is not a subscription token is reported by number, without the value, and nothing is saved", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/setup", { ...VALID_SETUP, claudeSubscriptionTokens: `${TOKEN_A}\nsk-ant-api03-APILEAK` });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Line 2");
    expect(html).toContain("This is not a Claude subscription token.");
    for (const fragment of ["APILEAK", "TOKEN_A"]) expect(html).not.toContain(fragment);
    expect(loadSecrets(paths)).toEqual(SECRETS);
  });
});

describe("several Anthropic API keys", () => {
  const EXTRA_A = "sk-ant-api03-EXTRA_A-value";
  const EXTRA_B = "sk-ant-api03-EXTRA_B-value";
  const LOGIN_TOKEN = "This looks like a Claude Code login token, not an API key. Create an API key at console.anthropic.com.";

  test("extra keys are saved in order, deduplicated, counted on the page and never rendered", async () => {
    const { app, paths, changed } = setup();
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      extraAnthropicApiKeys: `${EXTRA_A}\r\n\r\n  ${EXTRA_B}  \n${EXTRA_A}\n`,
    });
    expect(res.status).toBe(302);
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual([EXTRA_A, EXTRA_B]);
    expect(changed.at(-1)?.extraAnthropicApiKeys).toEqual([EXTRA_A, EXTRA_B]);

    const html = await (await req(app, "/setup")).text();
    expect(html).toContain("More Anthropic API keys (optional, one per line)");
    expect(html).toContain("2 more keys saved");
    expect(html).toContain("Remove the saved extra keys");
    for (const fragment of ["EXTRA_A", "EXTRA_B", API_KEY]) expect(html).not.toContain(fragment);
    expect(html).toMatch(/<textarea[^>]*name="extraAnthropicApiKeys"[^>]*><\/textarea>/);
  });

  test("a single saved extra key reads '1 more key saved'", async () => {
    const { app } = setup();
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: EXTRA_A });
    expect(await (await req(app, "/setup")).text()).toContain("1 more key saved");
  });

  test("an extra key equal to the main key is dropped", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: `${API_KEY}\n${EXTRA_A}` });
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual([EXTRA_A]);
  });

  test("a blank textarea keeps the saved extra keys; new lines replace them", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: `${EXTRA_A}\n${EXTRA_B}` });
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "", extraAnthropicApiKeys: "  \n" });
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual([EXTRA_A, EXTRA_B]);
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: EXTRA_B });
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual([EXTRA_B]);
  });

  test("the remove checkbox clears the saved extra keys", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: EXTRA_A });
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", removeExtraAnthropicApiKeys: "on" });
    const saved = loadSecrets(paths);
    expect(saved?.extraAnthropicApiKeys).toBeUndefined();
    expect(saved?.anthropicApiKey).toBe(API_KEY);
    expect(await (await req(app, "/setup")).text()).not.toContain("more key");
  });

  test("a bad line is reported by its line number, without the value, and nothing is saved", async () => {
    const { app, paths } = setup();
    await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: EXTRA_A });
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      extraAnthropicApiKeys: `${EXTRA_B}\n\nsk-ant has SPACEDKEY inside`,
    });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("Line 3");
    for (const fragment of ["SPACEDKEY", "EXTRA_B", "EXTRA_A"]) expect(html).not.toContain(fragment);
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual([EXTRA_A]);
  });

  test("more than 10 extra keys are refused", async () => {
    const { app, paths } = setup();
    const eleven = Array.from({ length: 11 }, (_, i) => `sk-ant-api03-MANY${i}`).join("\n");
    const res = await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: eleven });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("at most 10");
    expect(html).not.toContain("MANY");
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toBeUndefined();
  });

  test("a Claude Code login token is refused as the main key and as an extra line", async () => {
    const { app, paths } = setup();
    const main = await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "sk-ant-oat01-MAINLEAK" });
    expect(main.status).toBe(400);
    const mainHtml = await main.text();
    expect(mainHtml).toContain(LOGIN_TOKEN);
    expect(mainHtml).not.toContain("MAINLEAK");

    const extra = await post(app, "/setup", { ...VALID_SETUP, extraAnthropicApiKeys: `${EXTRA_A}\nsk-ant-oat01-EXTRALEAK` });
    expect(extra.status).toBe(400);
    const extraHtml = await extra.text();
    expect(extraHtml).toContain("Line 2");
    expect(extraHtml).toContain(LOGIN_TOKEN);
    expect(extraHtml).not.toContain("EXTRALEAK");
    expect(loadSecrets(paths)).toEqual(SECRETS);
  });
});

function fakeChecker(result: ClaudeCodeCheck) {
  let last: ClaudeCodeCheck | null = null;
  const run = vi.fn<ClaudeCodeChecker["run"]>(async () => {
    last = result;
    return result;
  });
  const invalidate = vi.fn<ClaudeCodeChecker["invalidate"]>();
  const checker: ClaudeCodeChecker = { run, last: () => last, invalidate };
  return { checker, run, invalidate };
}

describe("how the app reaches Claude", () => {
  const SUBSCRIPTION_LABEL = "My Claude subscription (uses the Claude Code installed on this computer)";
  const API_LABEL = "Anthropic API keys (pay as you go)";
  const NOTE = "Uses the same limits as your own Claude use. When the limit is reached, jobs fail until it resets and you press Retry.";
  const BACKUP_LABEL = "When the subscription limit is reached, use the API keys";
  const NOT_LOGGED_IN = "Claude Code is not logged in on this computer. Run `claude` once and log in.";
  const WORKS: ClaudeCodeCheck = { ok: true, version: "2.1.300", login: "subscription", message: "Claude Code 2.1.300 works." };
  const subscriptionSetup = (over: Record<string, string> = {}) => {
    const { anthropicApiKey: _key, ...rest } = VALID_SETUP;
    return { ...rest, aiMode: "subscription", claudeCommand: "claude", ...over };
  };

  test('shows the "How should the app reach Claude?" choice with both options', async () => {
    const { app } = setup();
    const html = await (await req(app, "/setup")).text();
    expect(html).toContain("How should the app reach Claude?");
    expect(html).toContain(SUBSCRIPTION_LABEL);
    expect(html).toContain(API_LABEL);
    expect(html).toContain(NOTE);
    expect(html).toContain(BACKUP_LABEL);
    expect(html).toMatch(/<input type="radio" name="aiMode" value="subscription"[^>]*>/);
    // Old settings load as API mode, so that option is the one selected.
    expect(html).toMatch(/<input type="radio" name="aiMode" value="api" checked=""\/?>/);
    expect(html).toContain('action="/setup/check-claude-code"');
    // The button checks the saved command, not the text typed in the field.
    expect(html).toContain("The check uses the saved command. Save first if you changed it.");
  });

  test("saves subscription mode without any API key", async () => {
    const { checker, run, invalidate } = fakeChecker(WORKS);
    const { app, paths } = setup({ secrets: false, profile: false, checker });
    const res = await post(app, "/setup", subscriptionSetup());
    expect(res.status).toBe(302);
    expect(loadSettings(paths).ai).toEqual({ mode: "subscription", claudeCommand: "claude", useApiKeysWhenLimited: false });
    const saved = loadSecrets(paths);
    expect(saved?.anthropicApiKey).toBeUndefined();
    expect(saved?.extraAnthropicApiKeys).toBeUndefined();
    // The save runs the check with the tiny call.
    expect(run).toHaveBeenCalledWith(true);
    // Calls wait for that check: the login may have changed since the last one.
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.invocationCallOrder[0]!).toBeLessThan(run.mock.invocationCallOrder[0]!);

    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/<input type="radio" name="aiMode" value="subscription" checked=""\/?>/);
    expect(html).toContain("Claude Code 2.1.300 works.");
  });

  test("API mode still requires a key", async () => {
    const { checker, run } = fakeChecker(WORKS);
    const { app, paths } = setup({ secrets: false, profile: false, checker });
    const res = await post(app, "/setup", subscriptionSetup({ aiMode: "api" }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter an Anthropic API key, or choose your Claude subscription.");
    expect(loadSecrets(paths)).toBeNull();
    expect(run).not.toHaveBeenCalled();

    // An extra key alone is enough.
    const extraOnly = await post(app, "/setup", subscriptionSetup({ aiMode: "api", extraAnthropicApiKeys: "sk-ant-api03-ONLY" }));
    expect(extraOnly.status).toBe(302);
    expect(loadSecrets(paths)?.extraAnthropicApiKeys).toEqual(["sk-ant-api03-ONLY"]);
    expect(loadSettings(paths).ai.mode).toBe("api");
  });

  test("saves even when the check fails and shows the check message as a warning", async () => {
    const { checker } = fakeChecker({ ok: false, version: "2.1.300", message: NOT_LOGGED_IN });
    const { app, paths } = setup({ checker });
    const res = await post(app, "/setup", subscriptionSetup());
    expect(res.status).toBe(302);
    expect(loadSettings(paths).ai.mode).toBe("subscription");
    const html = await (await req(app, "/setup")).text();
    expect(html).toContain(`<p class="warn">${NOT_LOGGED_IN}</p>`);
  });

  test("the Check Claude Code button runs the check with the tiny call and shows the result", async () => {
    const { checker, run } = fakeChecker({ ok: false, message: "Claude Code was not found. Install it, or set its path on the setup page." });
    const { app } = setup({ checker });
    const res = await post(app, "/setup/check-claude-code", {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/setup");
    expect(run).toHaveBeenCalledWith(true);
    expect(await (await req(app, "/setup")).text()).toContain("Claude Code was not found. Install it, or set its path on the setup page.");

    const crossSite = await post(app, "/setup/check-claude-code", {}, { origin: "http://evil.example" });
    expect(crossSite.status).toBe(403);
    expect(run).toHaveBeenCalledTimes(1);
  });

  test("the backup checkbox is disabled when no API keys are saved", async () => {
    const { checker } = fakeChecker(WORKS);
    const none = setup({ secrets: false, profile: false, checker });
    expect(await (await req(none.app, "/setup")).text()).toMatch(/<input type="checkbox" name="useApiKeysWhenLimited" value="on" disabled=""\/?>/);
    // A posted tick without any key is not kept.
    await post(none.app, "/setup", subscriptionSetup({ useApiKeysWhenLimited: "on" }));
    expect(loadSettings(none.paths).ai.useApiKeysWhenLimited).toBe(false);

    const withKey = setup({ checker });
    const enabled = await (await req(withKey.app, "/setup")).text();
    expect(enabled).toMatch(/<input type="checkbox" name="useApiKeysWhenLimited" value="on"\/?>/);
    await post(withKey.app, "/setup", subscriptionSetup({ useApiKeysWhenLimited: "on" }));
    expect(loadSettings(withKey.paths).ai.useApiKeysWhenLimited).toBe(true);
    expect(await (await req(withKey.app, "/setup")).text()).toMatch(/name="useApiKeysWhenLimited" value="on" checked=""\/?>/);
  });

  test("the command path field defaults to claude and rejects an empty value", async () => {
    const { checker, run } = fakeChecker(WORKS);
    const { app, paths } = setup({ checker });
    expect(await (await req(app, "/setup")).text()).toMatch(/<input type="text"[^>]* id="claudeCommand" name="claudeCommand" value="claude"(?: aria-describedby="claudeCommand-hint")?\/?>/);

    const res = await post(app, "/setup", subscriptionSetup({ claudeCommand: "   " }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Enter the command that starts Claude Code");
    expect(loadSettings(paths).ai.mode).toBe("api");
    expect(run).not.toHaveBeenCalled();

    await post(app, "/setup", subscriptionSetup({ claudeCommand: "  C:\\Tools\\claude.cmd " }));
    expect(loadSettings(paths).ai.claudeCommand).toBe("C:\\Tools\\claude.cmd");
  });

  test("a page without the choice (opened before it existed) keeps the stored mode", async () => {
    const { checker, run } = fakeChecker(WORKS);
    const { app, paths } = setup({ settings: { ai: { mode: "subscription", claudeCommand: "my-claude", useApiKeysWhenLimited: true } }, checker });
    expect((await post(app, "/setup", VALID_SETUP)).status).toBe(302);
    expect(loadSettings(paths).ai).toEqual({ mode: "subscription", claudeCommand: "my-claude", useApiKeysWhenLimited: true });
    expect(run).toHaveBeenCalledWith(true);
  });

  test("API mode saves without running the check", async () => {
    const { checker, run, invalidate } = fakeChecker(WORKS);
    const { app } = setup({ checker });
    expect((await post(app, "/setup", { ...VALID_SETUP, aiMode: "api", claudeCommand: "claude" })).status).toBe(302);
    expect(run).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  test("no secret value ever appears in the HTML, with the check line shown", async () => {
    const { checker } = fakeChecker({ ok: false, message: NOT_LOGGED_IN });
    const { app, paths } = setup({ checker });
    saveSecrets(paths, { ...SECRETS, extraAnthropicApiKeys: ["sk-ant-api03-EXTRA_SECRET"], telegramBotToken: BOT_TOKEN });
    await post(app, "/setup", subscriptionSetup({ anthropicApiKey: "", gmailAppPassword: "", useApiKeysWhenLimited: "on" }));
    await post(app, "/setup/check-claude-code", {});
    const html = await (await req(app, "/setup")).text();
    expect(html).toContain(NOT_LOGGED_IN);
    for (const secret of [API_KEY, APP_PASSWORD, BOT_TOKEN, "EXTRA_SECRET"]) expect(html).not.toContain(secret);
  });

  test("htmx request passes the csrf guard", async () => {
    const { checker, run } = fakeChecker(WORKS);
    const { app } = setup({ checker });
    const res = await post(app, "/setup/check-claude-code", {}, { origin: `http://${HOST}`, "hx-request": "true" });
    expect(res.status).not.toBe(403);
    expect(res.status).toBe(302);
    expect(run).toHaveBeenCalledWith(true);
    // htmx follows the redirect and swaps the status panel out of the page it gets.
    const html = await (await req(app, res.headers.get("location") ?? "/setup")).text();
    expect(html).toMatch(/<div[^>]*id="claude-check-panel"[^>]*>[\s\S]*?Claude Code 2\.1\.300 works\./);
  });

  test("a check still running shows in the status panel", async () => {
    const { app } = setup();
    const html = await (await req(app, "/setup?checking=1")).text();
    const panel = /<div[^>]*id="claude-check-panel"[^>]*>[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
    expect(panel).toContain("The Claude Code check is still running. Reload this page in a minute to see its result.");
    // The sentence appears once on the page: in the panel, not again in the notice banner.
    expect(html.split("The Claude Code check is still running.")).toHaveLength(2);
    expect(html).not.toMatch(/class="notice[\s"]/);

    const saved = await (await req(app, "/setup?saved=1&checking=1")).text();
    expect(saved.split("The Claude Code check is still running.")).toHaveLength(2);
    expect(saved).toMatch(/class="notice[\s"][\s\S]*?Saved\./);
  });

  test("a failed check request answers plain text that htmx swaps into the status region", async () => {
    // Started without the check: the same 404 text with or without htmx (JS-off behaviour unchanged).
    const { app } = setup();
    const variants: Record<string, string>[] = [{}, { "hx-request": "true" }];
    for (const headers of variants) {
      const res = await post(app, "/setup/check-claude-code", {}, headers);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("This app was started without the Claude Code check.");
    }
    // The button targets the live region, so an error body (no #claude-check-panel in it) lands there.
    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/<button[^>]*hx-target="#claude-check-status"/);
  });

  test("saved secrets are never in the page", async () => {
    const { app, paths } = setup({ secrets: false, profile: false });
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      anthropicApiKey: "sk-ant-api-SECRET-2",
      gmailAppPassword: "pw-SECRET-1",
      claudeSubscriptionTokens: "sk-ant-oat01-SECRET-3",
    });
    expect(res.status).toBe(302);
    expect(loadSecrets(paths)).toMatchObject({
      anthropicApiKey: "sk-ant-api-SECRET-2",
      gmailAppPassword: "pw-SECRET-1",
      claudeSubscriptionTokens: ["sk-ant-oat01-SECRET-3"],
    });
    for (const url of ["/setup", "/setup?saved=1", "/setup?checking=1"]) {
      const html = await (await req(app, url)).text();
      for (const secret of ["pw-SECRET-1", "sk-ant-api-SECRET-2", "sk-ant-oat01-SECRET-3", "SECRET"]) {
        expect(html).not.toContain(secret);
      }
    }
  });
});

describe("telegram and extension settings", () => {
  test("a bot token is saved, kept when the field is blank, and never rendered", async () => {
    const { app, paths } = setup();
    expect((await post(app, "/setup", { ...VALID_SETUP, telegramBotToken: BOT_TOKEN })).status).toBe(302);
    expect(loadSecrets(paths)?.telegramBotToken).toBe(BOT_TOKEN);

    const html = await (await req(app, "/setup")).text();
    expect(html).not.toContain(BOT_TOKEN);
    expect(html).not.toContain("AAH-bot_token");
    expect(html).toMatch(/<input[^>]*type="password"[^>]*name="telegramBotToken"[^>]*value=""/);
    expect(html).toContain("A value is stored");

    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "", telegramBotToken: "" });
    expect(loadSecrets(paths)?.telegramBotToken).toBe(BOT_TOKEN);
  });

  test("a failed save does not render the bot token back either", async () => {
    const { app } = setup();
    const res = await post(app, "/setup", { ...VALID_SETUP, telegramBotToken: BOT_TOKEN, fitThreshold: "999" });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(BOT_TOKEN);
  });

  test("a bot token with a space is rejected with a field error and nothing is saved", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/setup", { ...VALID_SETUP, telegramBotToken: "bad token" });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).not.toContain("bad token");
    expect(loadSecrets(paths)?.telegramBotToken).toBeUndefined();
  });

  test("the pairing code and an unpaired state are shown", async () => {
    const { app, paths } = setup();
    const html = await (await req(app, "/setup")).text();
    const code = getPairingCode(paths);
    expect(html).toContain(code);
    expect(html).toMatch(/Paired:\s*<strong>no<\/strong>/);
    expect(html).toMatch(/<form id="unpair-form" method="post" action="\/telegram\/unpair">/);
  });

  test("the bound chat is shown as paired yes but its id is not rendered", async () => {
    const { app, paths } = setup();
    saveSecrets(paths, { ...SECRETS, telegramChatId: 987654321 });
    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/Paired:\s*<strong>yes<\/strong>/);
    expect(html).not.toContain("987654321");
  });

  test("the extension token is generated on the first save, kept on later saves, and shown once", async () => {
    const { app, paths } = setup({ secrets: false, profile: false });
    expect((await post(app, "/setup", VALID_SETUP)).status).toBe(302);
    const token = loadSecrets(paths)?.extensionToken ?? "";
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const first = await (await req(app, "/setup")).text();
    expect(first).toContain(token);
    const second = await (await req(app, "/setup")).text();
    expect(second).not.toContain(token);
    expect(second).toContain("A token is stored");

    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "" });
    expect(loadSecrets(paths)?.extensionToken).toBe(token);
    expect(await (await req(app, "/setup")).text()).not.toContain(token);
  });

  test("a token already stored (older secrets file with a token) is not replaced or shown", async () => {
    const { app, paths } = setup();
    const stored = "cd".repeat(32);
    saveSecrets(paths, { ...SECRETS, extensionToken: stored });
    await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "" });
    expect(loadSecrets(paths)?.extensionToken).toBe(stored);
    expect(await (await req(app, "/setup")).text()).not.toContain(stored);
  });

  test("Regenerate replaces the token, shows the new one once and never the old one", async () => {
    const { app, paths, changed } = setup();
    const old = "ab".repeat(32);
    saveSecrets(paths, { ...SECRETS, extensionToken: old });
    const res = await post(app, "/extension/regenerate", {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/setup?saved=1");
    const fresh = loadSecrets(paths)?.extensionToken ?? "";
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe(old);
    expect(changed.at(-1)?.extensionToken).toBe(fresh);

    const page = await (await req(app, "/setup")).text();
    expect(page).toContain(fresh);
    expect(page).not.toContain(old);
    expect(await (await req(app, "/setup")).text()).not.toContain(fresh);
    // The other secrets survive.
    expect(loadSecrets(paths)).toMatchObject(SECRETS);
  });

  test("Regenerate without saved setup is refused", async () => {
    const { app } = setup({ secrets: false, profile: false });
    const res = await post(app, "/extension/regenerate", {});
    expect(res.status).toBe(400);
  });

  test("Unpair clears the chat id, keeps the bot token and rotates the pairing code", async () => {
    const { app, paths } = setup();
    saveSecrets(paths, { ...SECRETS, telegramBotToken: BOT_TOKEN, telegramChatId: 555 });
    const before = getPairingCode(paths);
    const res = await post(app, "/telegram/unpair", {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/setup?saved=1");
    const after = loadSecrets(paths);
    expect(after?.telegramChatId).toBeUndefined();
    expect(after?.telegramBotToken).toBe(BOT_TOKEN);
    expect(after).toMatchObject(SECRETS);
    expect(getPairingCode(paths)).not.toBe(before);
    expect(await (await req(app, "/setup")).text()).toMatch(/Paired:\s*<strong>no<\/strong>/);
  });

  test("Unpair also forgets the Telegram message links and pending deliveries", async () => {
    const { app, paths } = setup();
    saveSecrets(paths, { ...SECRETS, telegramChatId: 555 });
    const state = createTelegramState(paths);
    state.setOffset(9);
    state.rememberMessage(4, { jobId: 1, kind: "question" });
    state.addPendingDelivery(1);
    expect((await post(app, "/telegram/unpair", {})).status).toBe(302);
    expect(state.lookupMessage(4)).toBeUndefined();
    expect(state.listPendingDeliveries()).toEqual([]);
    expect(state.getOffset()).toBe(9);
  });

  test("a corrupt telegram-state.json does not break the setup page: it is moved aside and the page shows a new code", async () => {
    const { app, paths } = setup();
    saveSecrets(paths, { ...SECRETS, telegramBotToken: BOT_TOKEN, telegramChatId: 555 });
    fs.writeFileSync(paths.telegramStateFile, "{ not json");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await req(app, "/setup");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(getPairingCode(paths));
    expect(fs.readdirSync(paths.dataDir).some((name) => /^telegram-state\.corrupt-.+\.json$/.test(name))).toBe(true);
    // The binding in the secrets file is not touched.
    expect(loadSecrets(paths)?.telegramChatId).toBe(555);
    expect(log).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  test("Unpair with nothing saved just rotates the code", async () => {
    const { app, paths } = setup({ secrets: false, profile: false });
    const before = getPairingCode(paths);
    expect((await post(app, "/telegram/unpair", {})).status).toBe(302);
    expect(getPairingCode(paths)).not.toBe(before);
    expect(loadSecrets(paths)).toBeNull();
  });

  test("the new endpoints are POST only and obey the Host and Origin guards", async () => {
    const { app, paths } = setup();
    saveSecrets(paths, { ...SECRETS, telegramChatId: 5 });
    expect((await req(app, "/telegram/unpair")).status).toBe(404);
    expect((await req(app, "/extension/regenerate")).status).toBe(404);
    const evil = await post(app, "/telegram/unpair", {}, { origin: "http://evil.example" });
    expect(evil.status).toBe(403);
    expect(loadSecrets(paths)?.telegramChatId).toBe(5);
    const rebind = await post(app, "/extension/regenerate", {}, { host: "evil.example" });
    expect(rebind.status).toBe(403);
    expect(loadSecrets(paths)?.extensionToken).toBeUndefined();
  });

  test("the setup page is not cached by the browser", async () => {
    const { app } = setup();
    expect((await req(app, "/setup")).headers.get("cache-control")).toBe("no-store");
  });
});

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
    // The first save also creates the extension token.
    expect(loadSecrets(paths)).toEqual({ ...SECRETS, extensionToken: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(changed).toEqual([loadSecrets(paths)]);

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
    expect(loadSecrets(paths)).toMatchObject(SECRETS);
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
    expect(html.match(/<div class="error[\s"]/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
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

  test("setup page has a Portal applications section with the risk text and the defaults", async () => {
    const { app } = setup();
    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/<h2[^>]*>Portal applications<\/h2>/);
    expect(html).toContain("may break the terms of use of the portal");
    expect(html).toContain("get your account restricted");
    expect(html).toContain("must stay open");
    expect(html).toMatch(/<option value="assisted" selected="">/);
    expect(html).toMatch(/<option value="off"(?! selected)/);
    expect(html).toMatch(/<option value="auto"(?! selected)/);
    expect(html).toMatch(/name="dailyPortalCap"[^>]*value="20"/);
    expect(html).toMatch(/name="portalPacingSeconds"[^>]*value="90"/);
  });

  test("POST /setup saves the portal mode, cap and pacing, and the page shows them again", async () => {
    const { app, paths } = setup();
    const res = await post(app, "/setup", {
      ...VALID_SETUP,
      anthropicApiKey: "",
      gmailAppPassword: "",
      portalApplyMode: "auto",
      dailyPortalCap: "5",
      portalPacingSeconds: "120",
    });
    expect(res.status).toBe(302);
    expect(loadSettings(paths)).toMatchObject({
      portalApplyMode: "auto",
      portalPacingSeconds: 120,
      dailyCaps: { portal: 5 },
    });
    const html = await (await req(app, "/setup")).text();
    expect(html).toMatch(/<option value="auto" selected="">/);
    expect(html).toMatch(/name="dailyPortalCap"[^>]*value="5"/);
    expect(html).toMatch(/name="portalPacingSeconds"[^>]*value="120"/);
  });

  test("a setup form without the portal fields keeps the stored portal settings", async () => {
    const { app, paths } = setup();
    saveSettings(paths, {
      ...loadSettings(paths),
      portalApplyMode: "off",
      portalPacingSeconds: 200,
      dailyCaps: { ...loadSettings(paths).dailyCaps, portal: 3 },
    });
    const res = await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "" });
    expect(res.status).toBe(302);
    expect(loadSettings(paths)).toMatchObject({ portalApplyMode: "off", portalPacingSeconds: 200, dailyCaps: { portal: 3 } });
  });

  test("POST /setup rejects bad portal values with field errors and saves nothing", async () => {
    const { app, paths } = setup();
    const before = loadSettings(paths);
    const badValues: Record<string, string>[] = [
      { portalPacingSeconds: "30" },
      { portalPacingSeconds: "abc" },
      { dailyPortalCap: "-1" },
      { portalApplyMode: "yolo" },
    ];
    for (const bad of badValues) {
      const res = await post(app, "/setup", { ...VALID_SETUP, anthropicApiKey: "", gmailAppPassword: "", ...bad });
      expect(res.status).toBe(400);
      const html = await res.text();
      expect(html.match(/<div class="error[\s"]/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(loadSettings(paths)).toEqual(before);
    }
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
    expect(html.match(/<div class="error[\s"]/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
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
      "default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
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

  test("no page has inline script or external url", async () => {
    const { app, deps } = setup({ search: true });
    deps.vault.set("careers.acme.com", "me@gmail.com", "Pa55word");
    const pages: Array<[string, string]> = [];
    const get = async (label: string, res: Response | Promise<Response>) => {
      const r = await res;
      expect(r.status, label).toBe(200);
      pages.push([label, await r.text()]);
    };
    await get("jobs (empty)", req(app, "/jobs"));
    await post(app, "/jobs", { text: POST });
    await get("jobs (one job)", req(app, "/jobs"));
    await get("job", req(app, "/jobs/1"));
    await get("setup", req(app, "/setup"));
    await get("logins", req(app, "/logins"));
    await get("reveal", post(app, "/logins/reveal", { host: "careers.acme.com" }));
    await get("search", req(app, "/search"));
    expect(pages).toHaveLength(7);

    for (const [label, html] of pages) {
      expect(html, label).toMatch(/^<!doctype html>/i);
      expect(html, label).not.toMatch(/<script(?![^>]*\ssrc="\/)[^>]*>/);
      expect(html, label).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
      expect(html, label).not.toMatch(/<(?:link|script|img|iframe|source)\b[^>]*\s(?:src|href)="(?:https?:)?\/\//i);
      expect(html, label).not.toMatch(/<form\b[^>]*\saction="(?:https?:)?\/\//i);
      expect(html, label).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
      expect(html, label).not.toContain("javascript:");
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
    const res = await answerNow(app, repo, id, "30 days");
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

    // The question is carried in a hidden field, escaped like every other value on the page.
    expect(page).toContain('<input type="hidden" name="expectedQuestion" value="');
    expect(page).toMatch(/name="expectedQuestion" value="[^"]*&lt;b&gt;years&lt;\/b&gt;/);

    const res = await answerNow(app, repo, id, "yes");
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

    await answerNow(app, repo, id, "yes");
    expect(repo.get(id)?.state).toBe("sent");
    expect(sender.sent.map((m) => m.to)).toEqual(["hr@acme.com"]);
  });

  test("a job that failed the fact check three times shows its reason and no retry button", async () => {
    const { app, ai, repo } = setup();
    ai.draftResult = { subject: "Hello", body: "I have 7 years of React.", factsUsed: [], unknownQuestion: null };
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const id = Number(location.split("/").pop());
    await answerNow(app, repo, id, "no");
    await answerNow(app, repo, id, "no");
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
    // The Retry form names the question too, so a click on an old page cannot resume a different one.
    expect(page).toContain(`<input type="hidden" name="expectedQuestion" value="${NO_RESUME_QUESTION}"/>`);

    addResume(paths, "General", "cv.pdf", new Uint8Array([1, 2, 3]));
    const res = await answerForm(app, id, "", NO_RESUME_QUESTION);
    expect(res.status).toBe(302);
    expect(repo.get(id)?.state).toBe("practiced");
    expect(loadProfile(paths)?.answers[NO_RESUME_QUESTION.toLowerCase()]).toBeUndefined();
  });

  test("answering a job that is not waiting is a 400, not a crash", async () => {
    const { app } = setup();
    const created = await post(app, "/jobs", { text: POST });
    const location = created.headers.get("location") ?? "";
    const res = await post(app, `${location}/answer`, { answer: "x", expectedQuestion: "Notice period?" });
    expect(res.status).toBe(400);
  });

  describe("the question the answer was given for", () => {
    const parkOn = async (question: string) => {
      const t = setup();
      t.ai.draftResult = { subject: "s", body: "b", factsUsed: [], unknownQuestion: question };
      const created = await post(t.app, "/jobs", { text: POST });
      const location = created.headers.get("location") ?? "";
      return { ...t, id: Number(location.split("/").pop()), location };
    };

    test("the answer form carries the question as a hidden field (escaped)", async () => {
      const { app, location } = await parkOn('What is your "notice" period & <b>CTC</b>?');
      const page = await (await req(app, location)).text();
      expect(page).toContain(
        '<input type="hidden" name="expectedQuestion" value="What is your &quot;notice&quot; period &amp; &lt;b&gt;CTC&lt;/b&gt;?"/>',
      );
      expect(page).not.toContain("<b>CTC</b>");
    });

    test("an answer for a question that is no longer open shows a friendly page and saves nothing", async () => {
      const { app, repo, paths, id } = await parkOn("What is your notice period?");
      const res = await answerForm(app, id, "30 days", "A question from an older page?");
      expect(res.status).toBe(409);
      const html = await res.text();
      expect(html).toContain("That question changed");
      expect(html).toContain("please answer the new one");
      // The page shows the open question with a fresh form.
      expect(html).toContain("What is your notice period?");
      expect(html).toContain(`/jobs/${id}/answer`);
      expect(repo.get(id)).toMatchObject({ state: "needs_input", pendingQuestion: "What is your notice period?" });
      expect(loadProfile(paths)?.answers["what is your notice period?"]).toBeUndefined();
    });

    test("an answer posted without the question is treated the same way", async () => {
      const { app, repo, paths, id } = await parkOn("What is your notice period?");
      const res = await post(app, `/jobs/${id}/answer`, { answer: "30 days" });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain("That question changed");
      expect(repo.get(id)?.state).toBe("needs_input");
      expect(loadProfile(paths)?.answers["what is your notice period?"]).toBeUndefined();
    });

    test("the posted question is never put on the page unescaped", async () => {
      const { app, id } = await parkOn("What is your notice period?");
      const res = await answerForm(app, id, "x", '<img src=x onerror="alert(1)"><script>alert(2)</script>');
      expect(res.status).toBe(409);
      const html = await res.text();
      expect(html).not.toContain("<img src=x");
      expect(html).not.toContain("<script>alert(2)");
    });

    test("a question with line breaks matches although browsers post them as CRLF", async () => {
      const { app, ai, repo, id } = await parkOn("Describe your role.\nBe brief?");
      expect(repo.get(id)?.pendingQuestion).toBe("Describe your role.\nBe brief?");
      ai.draftResult = { subject: "s", body: "b", factsUsed: [], unknownQuestion: null };
      const res = await answerForm(app, id, "Backend", "Describe your role.\r\nBe brief?");
      expect(res.status).toBe(302);
      expect(repo.get(id)?.state).toBe("practiced");
    });

    test("an answer that waited in the queue behind another one is refused with the friendly page, not a 500", async () => {
      const { app, ai, repo, paths, id } = await parkOn("Q1?");
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      ai.writeEmail = async () => {
        await gate;
        return { subject: "s", body: "b", factsUsed: [], unknownQuestion: "Q2?" };
      };
      const first = answerForm(app, id, "a1", "Q1?");
      const second = answerForm(app, id, "a2", "Q1?");
      // Both handlers have read the job and the second is queued before the first run ends.
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const [one, two] = await Promise.all([first, second]);

      expect(one.status).toBe(302);
      expect(two.status).toBe(409);
      expect(await two.text()).toContain("That question changed");
      expect(repo.get(id)).toMatchObject({ state: "needs_input", pendingQuestion: "Q2?" });
      const answers = loadProfile(paths)?.answers ?? {};
      expect(answers["q1?"]).toBe("a1");
      expect(Object.values(answers)).not.toContain("a2");
    });
  });
});

describe("expired jobs", () => {
  async function expiredJob() {
    const t = setup();
    t.ai.draftResult = { subject: "s", body: "b", factsUsed: [], unknownQuestion: "What is your notice period?" };
    const created = await post(t.app, "/jobs", { text: POST });
    const id = Number((created.headers.get("location") ?? "").split("/").pop());
    const question = t.repo.get(id)?.pendingQuestion ?? "";
    t.repo.update(id, { state: "expired", reason: "no_answer_7d", pendingQuestion: null, pendingData: null });
    return { ...t, id, question };
  }

  test("the jobs list and the job page show the expired state with an explanation and no buttons", async () => {
    const { app, id } = await expiredJob();
    const list = await (await req(app, "/jobs")).text();
    expect(list).toContain("expired");
    expect(list).toContain("no_answer_7d");

    const page = await (await req(app, `/jobs/${id}`)).text();
    expect(page).toContain("expired");
    expect(page).toContain("no_answer_7d");
    expect(page).toMatch(/7 days/);
    expect(page).not.toContain(`/jobs/${id}/answer`);
    expect(page).not.toContain(`/jobs/${id}/retry`);
    expect(page).not.toContain(`/jobs/${id}/done`);
    expect(page).not.toContain('name="answer"');
  });

  test("an answer is refused with a clear message and nothing is saved", async () => {
    const { app, repo, paths, id, question } = await expiredJob();
    const res = await answerForm(app, id, "30 days", question);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This job expired");
    expect(repo.get(id)?.state).toBe("expired");
    expect(loadProfile(paths)?.answers["what is your notice period?"]).toBeUndefined();
  });

  test("Mark as done, Retry and Retry form once are refused", async () => {
    const { app, repo, sender, id } = await expiredJob();
    for (const action of ["done", "retry", "retry-form"]) {
      const res = await post(app, `/jobs/${id}/${action}`, {});
      expect(res.status, action).toBe(400);
    }
    expect(repo.get(id)?.state).toBe("expired");
    expect(repo.applicationsFor(id)).toEqual([]);
    expect(sender.sent).toEqual([]);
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

const FORM_URL = "https://jobs.example.com/apply/1?utm=x";
const FORM_TARGET = "https://jobs.example.com/apply/1";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

type FormAppSeed = { status: "sent" | "practiced" | "failed"; payload: Record<string, unknown>; error?: string };

/** A job that already went through the pipeline, written straight to the database (no browser in web tests). */
function formJob(
  repo: JobRepo,
  opts: {
    state: JobRow["state"];
    reason?: string | null;
    applyUrls?: string[];
    apps?: FormAppSeed[];
    pendingData?: unknown;
  },
): JobRow {
  const triage = baseTriage({ applyUrls: opts.applyUrls ?? [FORM_URL] });
  const job = repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
  repo.update(job.id, {
    state: opts.state,
    reason: opts.reason ?? null,
    triageJson: JSON.stringify(triage),
    dedupKey: makeDedupKey(triage.company, triage.role),
    ...(opts.pendingData !== undefined ? { pendingData: JSON.stringify(opts.pendingData) } : {}),
  });
  for (const a of opts.apps ?? []) {
    repo.recordApplication({
      jobId: job.id,
      channel: "form",
      target: FORM_TARGET,
      status: a.status,
      payloadJson: JSON.stringify(a.payload),
      error: a.error ?? null,
    });
  }
  return repo.get(job.id) ?? job;
}

function writeShot(paths: Paths, name: string): void {
  fs.writeFileSync(path.join(paths.screenshotsDir, name), PNG_BYTES);
}

describe("form channel: screenshots", () => {
  test("serves a job screenshot as image/png, including the after-submit one", async () => {
    const { app, paths } = setup();
    writeShot(paths, "12-3.png");
    writeShot(paths, "12-3-after.png");
    for (const name of ["12-3.png", "12-3-after.png"]) {
      const res = await req(app, `/screenshots/${name}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG_BYTES);
    }
  });

  test("rejects traversal, odd names and missing files with 404", async () => {
    const { app, paths } = setup();
    fs.writeFileSync(path.join(paths.dataDir, "secret.png"), PNG_BYTES);
    fs.writeFileSync(path.join(paths.screenshotsDir, "notes.txt"), "hello");
    fs.writeFileSync(path.join(paths.screenshotsDir, "1-1.png.txt"), "hello");
    fs.writeFileSync(path.join(paths.screenshotsDir, "1.png"), PNG_BYTES);
    fs.writeFileSync(path.join(paths.screenshotsDir, "1-1-before.png"), PNG_BYTES);
    fs.writeFileSync(path.join(paths.screenshotsDir, "1-1-after-after.png"), PNG_BYTES);
    writeShot(paths, "1-1.PNG");
    const names = [
      "..%2Fsecret.png",
      "..%5Csecret.png",
      "%2e%2e%2fsecret.png",
      "../secret.png",
      "1-1.png%00.txt",
      "notes.txt",
      "1-1.png.txt",
      "1.png",
      "1-1-before.png",
      "1-1-after-after.png",
      "1-1.PNG",
      "a-1.png",
      "9-9.png",
      "",
    ];
    for (const name of names) {
      const res = await req(app, `/screenshots/${name}`);
      expect(res.status, name).toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("image/png");
    }
  });

  test("does not follow a link that leads outside the screenshots folder", async () => {
    const { app, paths } = setup();
    const outside = path.join(paths.dataDir, "outside.png");
    fs.writeFileSync(outside, PNG_BYTES);
    try {
      fs.symlinkSync(outside, path.join(paths.screenshotsDir, "5-5.png"), "file");
    } catch (err) {
      // Windows only lets some accounts create symlinks; the name filter tests above still run.
      if ((err as NodeJS.ErrnoException).code === "EPERM") return;
      throw err;
    }
    const res = await req(app, "/screenshots/5-5.png");
    expect(res.status).toBe(404);
  });

  test("refuses a file whose real location is outside the folder, even where links cannot be created", async () => {
    const { app, paths } = setup();
    const outside = path.join(paths.dataDir, "7-7.png");
    fs.writeFileSync(outside, PNG_BYTES);
    writeShot(paths, "6-6.png");
    const real = fs.realpathSync;
    // Stands in for a link: the name inside the folder resolves to the file outside it.
    const spy = vi.spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike) =>
      String(p).endsWith("6-6.png") ? path.join(paths.dataDir, "..", path.basename(paths.dataDir), "7-7.png") : real(p)) as typeof fs.realpathSync);
    try {
      expect((await req(app, "/screenshots/6-6.png")).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
    expect((await req(app, "/screenshots/6-6.png")).status).toBe(200);
  });

  test("a screenshot name that is a folder is a 404, not an error", async () => {
    const { app, paths } = setup();
    fs.mkdirSync(path.join(paths.screenshotsDir, "4-4.png"));
    expect((await req(app, "/screenshots/4-4.png")).status).toBe(404);
  });
});

describe("form channel: job page", () => {
  test("shows each form application with its link, answers, resume, outcome and screenshot", async () => {
    const { app, repo, paths } = setup();
    writeShot(paths, "1-1.png");
    const job = formJob(repo, {
      state: "practiced",
      apps: [
        {
          status: "practiced",
          payload: {
            url: FORM_URL,
            fills: [
              { label: "Full name", value: "Test User" },
              { label: "Email", value: "me@gmail.com" },
            ],
            resumeLabel: "General",
            screenshotPath: path.join(paths.screenshotsDir, `${1}-1.png`),
            outcome: "practiced",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("form - practiced");
    expect(html).toContain(`<a href="${FORM_URL}" rel="noopener noreferrer" target="_blank">`);
    expect(html).toMatch(/<td>Full name<\/td>\s*<td>Test User<\/td>/);
    expect(html).toMatch(/<td>Email<\/td>\s*<td>me@gmail\.com<\/td>/);
    expect(html).toContain("General");
    expect(html).toContain("practiced");
    expect(html).toContain('<img src="/screenshots/1-1.png"');
  });

  test("escapes hostile labels, values, urls and outcomes, and ignores a hostile screenshot path", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "practiced",
      apps: [
        {
          status: "practiced",
          payload: {
            url: "javascript:alert(1)",
            fills: [{ label: '<script>alert("l")</script>', value: '"><img src=x onerror=alert(2)>' }],
            resumeLabel: "<b>cv</b>",
            screenshotPath: '..\\..\\x"><script>alert(3)</script>.png',
            outcome: "<i>done</i>",
            detail: "<u>detail</u>",
          },
          error: "<s>err</s>",
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>cv</b>");
    expect(html).not.toContain("<i>done</i>");
    expect(html).not.toContain("<u>detail</u>");
    expect(html).not.toContain("<s>err</s>");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(&quot;l&quot;)&lt;/script&gt;");
    expect(html).not.toContain("<img src=\"/screenshots/");
  });

  test("a job with a payload that is not JSON still renders", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "practiced" });
    repo.recordApplication({ jobId: job.id, channel: "form", target: FORM_TARGET, status: "practiced", payloadJson: "oops", error: null });
    expect((await req(app, `/jobs/${job.id}`)).status).toBe(200);
  });
});

describe("form channel: hand-off (needs_user)", () => {
  const filled = {
    status: "failed" as const,
    payload: {
      url: FORM_URL,
      fills: [
        { label: "Full name", value: "Test User" },
        { label: "Phone", value: "123" },
      ],
      resumeLabel: "General",
      screenshotPath: "C:\\data\\screenshots\\1-1.png",
      outcome: "validation_error",
    },
  };

  test("shows why, the link, the prepared answers in a pre, and the Mark as done button", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "needs_user",
      reason: "form: validation_error",
      apps: [filled],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("needs_user");
    expect(html).toContain("validation_error");
    // Plain-language explanation next to the code.
    expect(html).toMatch(/site (showed|reported|rejected)[^<]*(error|problem)/i);
    expect(html).toContain(`<a href="${FORM_URL}" rel="noopener noreferrer" target="_blank">`);
    expect(html).toMatch(/<pre[^>]*>[^<]*Full name: Test User\nPhone: 123[^<]*<\/pre>/);
    expect(html).toContain(`<form method="post" action="/jobs/${job.id}/done">`);
    expect(html).toContain("Mark as done");
  });

  test("explains a blocker that left no application row, and still offers the link and Mark as done", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toMatch(/captcha/i);
    expect(html).toMatch(/never solves|does not solve|can't solve|cannot solve/i);
    expect(html).toContain(`href="${FORM_URL}"`);
    expect(html).toContain(`/jobs/${job.id}/done`);
  });

  test("prepared answers come from the latest form application, and hostile labels are escaped", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "needs_user",
      reason: "form: validation_error",
      apps: [
        { status: "failed", payload: { url: FORM_URL, fills: [{ label: "Old label", value: "old value" }], outcome: "validation_error" } },
        {
          status: "failed",
          payload: {
            url: FORM_URL,
            fills: [{ label: '<img src=x onerror=alert(1)>', value: '</pre><script>alert(2)</script>' }],
            outcome: "validation_error",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    const pre = /<pre class="answers">([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
    expect(pre).toContain("&lt;img src=x onerror=alert(1)&gt;: &lt;/pre&gt;&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(pre).not.toContain("Old label");
    expect(html).not.toContain("<script>alert(2)");
    expect(html).not.toContain("<img src=x onerror");
  });

  test("never shows a password, even when one is in the stored answers", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "needs_user",
      reason: "form: validation_error",
      apps: [
        {
          status: "failed",
          payload: {
            url: FORM_URL,
            fills: [
              { label: "Full name", value: "Test User" },
              { label: "Password", value: "hunter2-secret" },
              { label: "Confirm password", value: "hunter2-secret" },
            ],
            outcome: "validation_error",
          },
        },
      ],
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("Full name: Test User");
    expect(html).not.toContain("hunter2-secret");
  });

  test("an apply link that is not http(s) is shown as text, not a link", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha", applyUrls: ["javascript:alert(1)"] });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain('href="javascript:');
  });

  test("a job that is not needs_user shows no Mark as done button", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "practiced" });
    expect(await (await req(app, `/jobs/${job.id}`)).text()).not.toContain("/done");
  });
});

describe("form channel: Retry after a hand-off (I4)", () => {
  const blockedBy = (reason: string) => ({ kind: "channels", channels: { form: { state: "needs_user", reason } } });

  test("a blocker found before any submit offers Retry, which runs the form again", async () => {
    const { deps, repo } = setup({ settings: { practiceMode: false } });
    const opened = vi.fn(async () => {
      throw new Error("no browser in web tests");
    });
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, { state: "needs_user", reason: "form: account_creation_disabled", pendingData: blockedBy("account_creation_disabled") });

    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`<form method="post" action="/jobs/${job.id}/retry">`);
    expect(html).toContain(`action="/jobs/${job.id}/done"`);

    const res = await post(app, `/jobs/${job.id}/retry`, {});
    expect(res.status).toBe(302);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(repo.get(job.id)).toMatchObject({ state: "failed", reason: "form: browser_unavailable" });
  });

  test("every pre-submit reason is retryable; validation errors and unconfirmed submits are not", async () => {
    const { app, repo } = setup();
    const retryable = [
      "captcha", "login_required", "register_required", "account_creation_disabled", "practice_mode",
      "verification_timeout", "verification_failed", "registration_failed", "registration_incomplete",
      "login_failed", "cross_site_redirect", "combined_application_form", "not_found", "linkedin",
      "browser_unavailable", "form_not_found", "linkedin_only", "setup_required",
    ];
    for (const reason of retryable) {
      const job = formJob(repo, { state: "needs_user", reason: `form: ${reason}`, pendingData: blockedBy(reason) });
      expect(await (await req(app, `/jobs/${job.id}`)).text(), reason).toContain(`action="/jobs/${job.id}/retry"`);
    }
    for (const reason of ["validation_error", "unconfirmed_submit"]) {
      const job = formJob(repo, { state: "needs_user", reason: `form: ${reason}`, pendingData: blockedBy(reason) });
      expect(await (await req(app, `/jobs/${job.id}`)).text(), reason).not.toContain(`action="/jobs/${job.id}/retry"`);
      expect((await post(app, `/jobs/${job.id}/retry`, {})).status).toBe(400);
    }
  });

  test("a job whose form submit was ever unconfirmed gets no general Retry, whatever stopped it later", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "needs_user",
      reason: "form: captcha",
      pendingData: blockedBy("captcha"),
      apps: [{ status: "failed", payload: { url: FORM_URL, fills: [], outcome: "unconfirmed" } }],
    });
    expect(await (await req(app, `/jobs/${job.id}`)).text()).not.toContain(`action="/jobs/${job.id}/retry"`);
    expect((await post(app, `/jobs/${job.id}/retry`, {})).status).toBe(400);
  });
});

describe("form channel: reason help texts (Q2, Q3)", () => {
  const codes = [
    "captcha", "login_required", "register_required", "account_creation_disabled", "practice_mode",
    "verification_timeout", "verification_failed", "registration_failed", "registration_incomplete",
    "login_failed", "cross_site_redirect", "combined_application_form", "not_found", "linkedin",
    "browser_unavailable", "form_not_found", "linkedin_only", "setup_required", "validation_error",
    "unconfirmed_submit", "form_error",
  ];

  test("every sign-in and hand-off reason code gets a plain-English line on the job page", async () => {
    const { app, repo } = setup();
    for (const code of codes) {
      const job = formJob(repo, { state: "needs_user", reason: `form: ${code}` });
      const html = await (await req(app, `/jobs/${job.id}`)).text();
      const handoff = /<div[^>]*class="warn\b[^"]*"[^>]*>(?:(?!<\/div>)[\s\S])*?<strong>This application needs you\.<\/strong>([\s\S]*?)<form/.exec(html)?.[1] ?? "";
      expect(handoff, code).toMatch(/<p>[^<]{20,}<\/p>/);
    }
  });

  test("login_failed no longer claims the tool signed in", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "needs_user", reason: "form: login_failed" });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("The tool signed in but");
  });

  test("a missing browser stays a failed job with the install command and a Retry button", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "failed",
      reason: "form: browser_unavailable",
      pendingData: { kind: "channels", channels: { form: { state: "failed", reason: "browser_unavailable" } } },
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("npx playwright install chromium");
    expect(html).toContain(`action="/jobs/${job.id}/retry"`);
  });
});

describe("form channel: mark as done", () => {
  test("POST /jobs/:id/done sends the job to sent/done_by_user and records a form application", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    const res = await post(app, `/jobs/${job.id}/done`, {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/jobs/${job.id}`);

    expect(repo.get(job.id)).toMatchObject({ state: "sent", reason: "form: done_by_user", pendingQuestion: null });
    expect(JSON.parse(repo.get(job.id)?.pendingData ?? "null")).toEqual({
      kind: "channels",
      channels: { form: { state: "sent", reason: "done_by_user" } },
    });
    const rows = repo.applicationsFor(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "form", status: "sent", target: FORM_TARGET, error: null });
    expect(JSON.parse(rows[0]?.payloadJson ?? "")).toEqual({ markedByUser: true });

    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain("done_by_user");
    expect(html).not.toContain(`/jobs/${job.id}/done`);
  });

  test("a hand-marked application does not use up the daily form cap, but later duplicates are still caught", async () => {
    const { app, deps, repo } = setup({ settings: { practiceMode: false } });
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    await post(app, `/jobs/${job.id}/done`, {});
    expect(repo.countSentToday("form", new Date())).toBe(0);
    expect(repo.hasApplication(makeDedupKey("Acme", "React Developer"), "form", FORM_TARGET, false)).toBe(true);

    // Same company and role pasted again: dropped as a duplicate, without opening a browser.
    const opened = vi.fn(async () => {
      throw new Error("no browser in web tests");
    });
    const created = await post(createApp({ ...deps, openPage: opened }), "/jobs", { text: `${POST} (again)` });
    const id = Number((created.headers.get("location") ?? "").split("/").pop());
    expect(repo.get(id)).toMatchObject({ state: "dropped", reason: "duplicate" });
    expect(opened).not.toHaveBeenCalled();
  });

  test("marking done twice, or on a job that is not needs_user, is a 400 and changes nothing", async () => {
    const { app, repo } = setup();
    const practised = formJob(repo, { state: "practiced" });
    const res = await post(app, `/jobs/${practised.id}/done`, {});
    expect(res.status).toBe(400);
    expect(repo.get(practised.id)?.state).toBe("practiced");
    expect(repo.applicationsFor(practised.id)).toHaveLength(0);

    const waiting = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    expect((await post(app, `/jobs/${waiting.id}/done`, {})).status).toBe(302);
    expect((await post(app, `/jobs/${waiting.id}/done`, {})).status).toBe(400);
    expect(repo.applicationsFor(waiting.id)).toHaveLength(1);
  });

  test("keeps what the email channel recorded: a capped email still waits for the sweep (Q4)", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "needs_user",
      reason: "form: captcha",
      pendingData: {
        kind: "channels",
        channels: { email: { state: "ready", reason: "daily_cap" }, form: { state: "needs_user", reason: "captcha" } },
      },
    });
    expect((await post(app, `/jobs/${job.id}/done`, {})).status).toBe(302);
    const after = repo.get(job.id);
    expect(after).toMatchObject({ state: "ready", reason: "daily_cap" });
    expect(JSON.parse(after?.pendingData ?? "null")).toEqual({
      kind: "channels",
      channels: { email: { state: "ready", reason: "daily_cap" }, form: { state: "sent", reason: "done_by_user" } },
    });
  });

  test("keeps a failed email retryable, and its reason, next to the form done by hand (Q4)", async () => {
    const { app, repo } = setup();
    const job = formJob(repo, {
      state: "failed",
      reason: "email: Could not reach Gmail.; form: unconfirmed_submit",
      apps: [{ status: "failed", payload: { url: FORM_URL, fills: [], outcome: "unconfirmed" } }],
      pendingData: {
        kind: "channels",
        channels: {
          email: { state: "failed", reason: "Could not reach Gmail." },
          form: { state: "failed", reason: "unconfirmed_submit" },
        },
      },
    });
    expect((await post(app, `/jobs/${job.id}/done`, {})).status).toBe(302);
    expect(repo.get(job.id)).toMatchObject({ state: "failed", reason: "email: Could not reach Gmail.; form: done_by_user" });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`action="/jobs/${job.id}/retry"`);
  });

  test("waits for a running pipeline job before it writes anything (Q4)", async () => {
    const { deps, repo } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slowAi: Ai = {
      triage: async () => {
        await gate;
        return baseTriage();
      },
      writeEmail: async () => ({ subject: "S", body: "B", factsUsed: [], unknownQuestion: null }),
      answerFormFields: async () => ({ answers: [] }),
    };
    const app = createApp({ ...deps, ai: slowAi });
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha" });

    const running = post(app, "/jobs", { text: "Globex is hiring a Go developer. Mail jobs@globex.com." });
    await new Promise((r) => setTimeout(r, 20));
    let finished = false;
    const done = Promise.resolve(post(app, `/jobs/${job.id}/done`, {})).then((res) => {
      finished = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 50));
    try {
      expect(finished).toBe(false);
      expect(repo.get(job.id)?.state).toBe("needs_user");
      expect(repo.applicationsFor(job.id)).toHaveLength(0);
    } finally {
      // Never leave the shared pipeline queue blocked for the other tests.
      release();
      await running;
    }
    expect((await done).status).toBe(302);
    expect(repo.get(job.id)?.state).toBe("sent");
  });

  test("an unknown job is 404, and a foreign Origin is refused", async () => {
    const { app, repo } = setup();
    expect((await post(app, "/jobs/999/done", {})).status).toBe(404);
    expect((await post(app, "/jobs/abc/done", {})).status).toBe(404);
    const job = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    const res = await post(app, `/jobs/${job.id}/done`, {}, { origin: "http://evil.example.com" });
    expect(res.status).toBe(403);
    expect(repo.get(job.id)?.state).toBe("needs_user");
  });
});

describe("form channel: retry the form once", () => {
  const unconfirmed: FormAppSeed = {
    status: "failed",
    payload: { url: FORM_URL, fills: [], outcome: "unconfirmed" },
    error: "No confirmation",
  };
  const memo = {
    kind: "channels",
    channels: { form: { state: "failed", reason: "unconfirmed_submit" } },
    formRetries: 0,
  };

  function noBrowser() {
    return vi.fn(async () => {
      throw new Error("no browser in web tests");
    });
  }

  test("an unconfirmed submit offers Retry form once, which runs only the form channel", async () => {
    const { deps, repo, sender } = setup({ settings: { practiceMode: false } });
    const opened = noBrowser();
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, { state: "failed", reason: "form: unconfirmed_submit", apps: [unconfirmed], pendingData: memo });

    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`<form method="post" action="/jobs/${job.id}/retry-form">`);
    expect(html).toContain("Retry form once");

    const res = await post(app, `/jobs/${job.id}/retry-form`, {});
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/jobs/${job.id}`);
    expect(opened).toHaveBeenCalledTimes(1);
    // The email channel is not touched, although the post has a contact address.
    expect(sender.sent).toHaveLength(0);
    expect(repo.applicationsFor(job.id).filter((a) => a.channel === "email")).toHaveLength(0);
    expect(repo.get(job.id)).toMatchObject({ state: "failed", reason: "form: browser_unavailable" });
  });

  test("the button is gone, and the route refuses, after the one retry was used", async () => {
    const { deps, repo } = setup({ settings: { practiceMode: false } });
    const opened = noBrowser();
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, {
      state: "failed",
      reason: "form: unconfirmed_submit",
      apps: [unconfirmed, unconfirmed],
      pendingData: { ...memo, formRetries: 1 },
    });

    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-form");
    expect(html).not.toContain("Retry form once");

    const res = await post(app, `/jobs/${job.id}/retry-form`, {});
    expect(res.status).toBe(400);
    expect(opened).not.toHaveBeenCalled();
    expect(repo.applicationsFor(job.id)).toHaveLength(2);
  });

  test("the limit comes from the applications table, so a lost pending memo does not reset it", async () => {
    const { deps, repo } = setup({ settings: { practiceMode: false } });
    const opened = noBrowser();
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, { state: "failed", reason: "Unexpected error (TypeError). Check the server log.", apps: [unconfirmed, unconfirmed] });
    expect(repo.get(job.id)?.pendingData).toBeNull();
    expect(await (await req(app, `/jobs/${job.id}`)).text()).not.toContain("retry-form");
    expect((await post(app, `/jobs/${job.id}/retry-form`, {})).status).toBe(400);
    expect(opened).not.toHaveBeenCalled();
  });

  test("while practice mode is on, Retry form once is hidden and refused (M1)", async () => {
    const { deps, repo } = setup({ settings: { practiceMode: true } });
    const opened = noBrowser();
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, { state: "failed", reason: "form: unconfirmed_submit", apps: [unconfirmed], pendingData: memo });

    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).not.toContain("retry-form");
    expect(html).toMatch(/practice mode/i);
    expect((await post(app, `/jobs/${job.id}/retry-form`, {})).status).toBe(400);
    expect(opened).not.toHaveBeenCalled();
    expect(repo.applicationsFor(job.id)).toHaveLength(1);
  });

  test("other failures and other states have no Retry form once", async () => {
    const { app, repo } = setup();
    const formError = formJob(repo, {
      state: "failed",
      reason: "form: form_error",
      apps: [{ status: "failed", payload: { url: FORM_URL, fills: [], outcome: "error" } }],
    });
    const waiting = formJob(repo, { state: "needs_user", reason: "form: captcha" });
    const practised = formJob(repo, { state: "practiced", apps: [{ status: "practiced", payload: { url: FORM_URL, fills: [], outcome: "practiced" } }] });
    for (const job of [formError, waiting, practised]) {
      expect(await (await req(app, `/jobs/${job.id}`)).text()).not.toContain("retry-form");
      expect((await post(app, `/jobs/${job.id}/retry-form`, {})).status).toBe(400);
    }
    expect((await post(app, "/jobs/999/retry-form", {})).status).toBe(404);
  });

  test("when the form is the only failed channel, only Retry form once is offered", async () => {
    const { deps, repo } = setup({ settings: { practiceMode: false } });
    const opened = noBrowser();
    const app = createApp({ ...deps, openPage: opened });
    const job = formJob(repo, { state: "failed", reason: "form: unconfirmed_submit", apps: [unconfirmed], pendingData: memo });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`action="/jobs/${job.id}/retry-form"`);
    expect(html).not.toContain(`action="/jobs/${job.id}/retry"`);
    // Mark as done stays available after checking the site (D4).
    expect(html).toContain(`action="/jobs/${job.id}/done"`);

    expect((await post(app, `/jobs/${job.id}/retry`, {})).status).toBe(400);
    expect(opened).not.toHaveBeenCalled();
    expect(repo.applicationsFor(job.id)).toHaveLength(1);
  });

  test("with a failed email as well, the general Retry is offered next to Retry form once", async () => {
    const { app, repo } = setup({ settings: { practiceMode: false } });
    const job = formJob(repo, {
      state: "failed",
      reason: "email: Could not reach Gmail.; form: unconfirmed_submit",
      apps: [unconfirmed],
      pendingData: { ...memo, channels: { ...memo.channels, email: { state: "failed", reason: "Could not reach Gmail." } } },
    });
    const html = await (await req(app, `/jobs/${job.id}`)).text();
    expect(html).toContain(`action="/jobs/${job.id}/retry-form"`);
    expect(html).toContain(`action="/jobs/${job.id}/retry"`);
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

  test("runDailySweep still finds a parked job behind more than 1000 newer jobs", async () => {
    const { deps, repo } = setup();
    const parked = repo.insertJob({ sourceKind: "text", sourceText: "x", sourceUrl: null });
    repo.update(parked.id, { state: "ready", reason: "daily_cap" });
    for (let i = 0; i < 1001; i += 1) repo.insertJob({ sourceKind: "text", sourceText: `n${i}`, sourceUrl: null });
    expect(repo.listByState("ready").map((j) => j.id)).toEqual([parked.id]);
    expect(await runDailySweep(deps)).toBe(1);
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
    for (const url of ["/resumes", "/resumes/x/delete", "/jobs/1/answer", "/jobs/1/retry", "/jobs/1/done", "/jobs/1/retry-form"]) {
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

describe("logins page", () => {
  const PASSWORD = `Pa55<b>&"'word`;

  function withLogin() {
    const ctx = setup();
    ctx.deps.vault.set("careers.acme.com", "me@gmail.com", PASSWORD);
    return ctx;
  }

  test("GET /logins lists host, username and date, and never a password", async () => {
    const { app, deps, paths } = withLogin();
    const res = await req(app, "/logins");
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("careers.acme.com");
    expect(html).toContain("me@gmail.com");
    expect(html).toContain(deps.vault.list()[0]?.createdAt ?? "missing");
    expect(html).toContain(paths.vaultFile);
    expect(html).not.toContain("Pa55");
    expect(html).not.toContain("&amp;&quot;&#39;word");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("an empty vault says so", async () => {
    const { app } = setup();
    const html = await (await req(app, "/logins")).text();
    expect(html).toContain("No logins saved yet");
  });

  test("each row reveals through a POST form that keeps the host out of the URL", async () => {
    const { app } = withLogin();
    const html = await (await req(app, "/logins")).text();

    expect(html).toMatch(/<form method="post" action="\/logins\/reveal">/);
    expect(html).toContain('name="host" value="careers.acme.com"');
    expect(html).not.toContain("/logins/reveal?");
  });

  test("POST /logins/reveal shows the password once, escaped, and is never cached", async () => {
    const { app } = withLogin();
    const res = await post(app, "/logins/reveal", { host: "careers.acme.com" });
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("Pa55&lt;b&gt;&amp;&quot;&#39;word");
    expect(html).not.toContain("<b>&");
    expect(html).toContain("careers.acme.com");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");

    const after = await (await req(app, "/logins")).text();
    expect(after).not.toContain("Pa55");
  });

  test("reveal is POST-only: a GET, or a host in the query string, shows nothing", async () => {
    const { app } = withLogin();

    const get = await req(app, "/logins/reveal?host=careers.acme.com");
    expect(get.status).toBe(404);
    expect(await get.text()).not.toContain("Pa55");

    const queryOnly = await req(app, "/logins/reveal?host=careers.acme.com", { method: "POST" });
    expect(queryOnly.status).toBe(400);
    expect(await queryOnly.text()).not.toContain("Pa55");
  });

  test("reveal refuses a cross-site POST and an unknown Host header", async () => {
    const { app } = withLogin();

    const crossSite = await post(app, "/logins/reveal", { host: "careers.acme.com" }, { origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.text()).not.toContain("Pa55");

    const wrongHost = await post(app, "/logins/reveal", { host: "careers.acme.com" }, { host: "evil.example:4477" });
    expect(wrongHost.status).toBe(403);
  });

  test("reveal for a host with no saved login, or an invalid host, is a plain error without a password", async () => {
    const { app } = withLogin();

    const missing = await post(app, "/logins/reveal", { host: "other.example.com" });
    expect(missing.status).toBe(404);

    const invalid = await post(app, "/logins/reveal", { host: "../../vault.key" });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain("Pa55");
  });

  test("a damaged vault key gives a fixed message, not the library's error text", async () => {
    const { app, paths } = withLogin();
    fs.writeFileSync(paths.vaultKeyFile, "not a key\n");

    const res = await post(app, "/logins/reveal", { host: "careers.acme.com" });
    const html = await res.text();

    expect(res.status).toBe(400);
    expect(html).toContain("could not be opened");
    expect(html).not.toContain("Pa55");
  });

  test("the nav links to the logins page", async () => {
    const { app } = setup();
    expect(await (await req(app, "/jobs")).text()).toMatch(/<a href="\/logins"[^>]*>(?:(?!<\/a>)[\s\S])*Logins<\/span><\/a>/);
  });
});

describe("browser help on the job page", () => {
  test("a job that could not start the browser shows the install command", async () => {
    const { app, repo } = setup();
    const job = repo.insertJob({ sourceKind: "text", sourceText: POST, sourceUrl: null });
    repo.update(job.id, { state: "failed", reason: "form: browser_unavailable" });

    const html = await (await req(app, `/jobs/${job.id}`)).text();

    expect(html).toContain("npx playwright install chromium");
    expect(html).toContain("Retry");
  });
});

describe("found jobs", () => {
  const found: Listing = {
    source: "himalayas",
    sourceLabel: "Himalayas",
    externalId: "hm-42",
    url: "https://himalayas.app/companies/acme/jobs/react-developer",
    applyUrl: "https://acme.example/apply",
    company: "Acme",
    title: "React Developer",
    location: "Worldwide",
    remote: true,
    postedAt: "2026-12-01T00:00:00.000Z",
    text: "Build React apps.",
    applyPolicy: "listing_only",
  };

  test('the jobs list and job page show "via Himalayas" with the listing link for a found job', async () => {
    const { app, repo, searchRepo } = setup({ search: true });
    const job = repo.insertJob({ sourceKind: "url", sourceText: "Build React apps.", sourceUrl: found.url, origin: "search" });
    const hit = searchRepo.recordHit(found, "admitted", null, makeDedupKey("Acme", "React Developer"));
    searchRepo.updateHit(hit.id, { jobId: job.id });

    const link = `<a href="${found.url}" rel="noopener noreferrer" target="_blank">Himalayas</a>`;
    const list = await (await req(app, "/jobs")).text();
    expect(list).toContain(`Found by search · via ${link}`);
    const page = await (await req(app, `/jobs/${job.id}`)).text();
    expect(page).toContain(`Found by search · via ${link}`);
  });

  test("a listing link that is not http(s) is shown as plain text, never as a link", async () => {
    const { app, repo, searchRepo } = setup({ search: true });
    const hostile = { ...found, externalId: "hm-43", url: "javascript:alert(1)" };
    const job = repo.insertJob({ sourceKind: "text", sourceText: "Build React apps.", sourceUrl: null, origin: "search" });
    const hit = searchRepo.recordHit(hostile, "admitted", null, makeDedupKey("Acme", "React Developer"));
    searchRepo.updateHit(hit.id, { jobId: job.id });

    for (const html of [await (await req(app, "/jobs")).text(), await (await req(app, `/jobs/${job.id}`)).text()]) {
      expect(html).toContain("Found by search · via Himalayas");
      expect(html).not.toMatch(/href="javascript:/i);
    }
    for (const url of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,x", "https:example.com", "http:/x"]) {
      expect(foundViaLine({ label: "Board", url }), url).toBe("Found by search · via Board");
    }
    expect(foundViaLine({ label: "Board", url: "HTTPS://board.example/j/1" })).toContain('href="HTTPS://board.example/j/1"');
  });

  test("a shared job shows no search attribution", async () => {
    const { app, repo } = setup({ search: true });
    const job = repo.insertJob({ sourceKind: "url", sourceText: POST, sourceUrl: "https://acme.example/jobs/1" });
    expect(await (await req(app, "/jobs")).text()).not.toContain("Found by search");
    expect(await (await req(app, `/jobs/${job.id}`)).text()).not.toContain("Found by search");
  });

  test("every page links to Search", async () => {
    const { app } = setup();
    expect(await (await req(app, "/jobs")).text()).toMatch(/<a href="\/search"[^>]*>(?:(?!<\/a>)[\s\S])*Search<\/span><\/a>/);
  });
});
