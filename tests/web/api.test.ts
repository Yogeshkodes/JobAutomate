import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Ai, EmailDraft, FormAnswers, Triage } from "../../src/ai/types.js";
import { Vault } from "../../src/accounts/vault.js";
import type { EmailSender, OutgoingEmail } from "../../src/apply/emailSender.js";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { generateExtensionToken, loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../../src/config/settings.js";
import { openDb } from "../../src/db/db.js";
import { JobRepo } from "../../src/db/jobs.js";
import type { FetchFn } from "../../src/intake/intake.js";
import type { PipelineDeps } from "../../src/pipeline/processJob.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { loadProfile, saveProfile } from "../../src/profile/store.js";
import { createApp } from "../../src/web/app.js";

const HOST = "127.0.0.1:4477";
const TOKEN = "ab".repeat(32);
const EXT_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const POST = "Acme is hiring a React Developer. Send your CV to hr@acme.com.";

const tmpDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function triage(): Triage {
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
  };
}

class FakeAi implements Ai {
  triaged: string[] = [];
  failWith: Error | null = null;

  async triage(input: Parameters<Ai["triage"]>[0]): Promise<Triage> {
    if (input.kind === "text") this.triaged.push(input.text);
    if (this.failWith) throw this.failWith;
    return triage();
  }

  async writeEmail(): Promise<EmailDraft> {
    return { subject: "Application", body: "Hello.", factsUsed: [], unknownQuestion: null };
  }

  async answerFormFields(): Promise<FormAnswers> {
    return { answers: [] };
  }
}

class FakeSender implements EmailSender {
  sent: OutgoingEmail[] = [];

  async send(mail: OutgoingEmail): Promise<{ messageId: string }> {
    this.sent.push(mail);
    return { messageId: "<id@test>" };
  }
}

function setup(opts: { token?: string | null; now?: () => Date } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-api-"));
  tmpDirs.push(dataDir);
  const paths: Paths = resolvePaths(dataDir);
  const secrets: Secrets = {
    anthropicApiKey: "sk-ant-test-1234567890",
    gmailAddress: "me@gmail.com",
    gmailAppPassword: "abcd efgh ijkl mnop",
    ...(opts.token === null ? {} : { extensionToken: opts.token ?? TOKEN }),
  };
  saveSecrets(paths, secrets);
  saveProfile(paths, { ...emptyProfile(), fullName: "Test User" });
  saveSettings(paths, { ...DEFAULT_SETTINGS, practiceMode: true });

  const repo = new JobRepo(openDb(":memory:"));
  const ai = new FakeAi();
  const sender = new FakeSender();
  const fetched: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    fetched.push(String(url));
    throw new Error("no network in tests");
  };
  const deps: PipelineDeps & { fetchFn: FetchFn; onSecretsChanged(s: Secrets): void; allowedHosts: string[] } = {
    repo,
    ai,
    sender,
    paths,
    getProfile: (): Profile => loadProfile(paths) ?? emptyProfile(),
    getSettings: () => loadSettings(paths),
    now: opts.now ?? (() => new Date()),
    openPage: async () => {
      throw new Error("no browser in api tests");
    },
    vault: new Vault(paths),
    mail: { fetchSince: async () => [] },
    getSecrets: () => loadSecrets(paths),
    fetchFn,
    onSecretsChanged: () => {},
    allowedHosts: [HOST, "localhost:4477"],
  };
  return { app: createApp(deps), deps, repo, ai, sender, fetched, paths };
}

type App = ReturnType<typeof setup>["app"];

function intake(
  app: App,
  body: unknown,
  headers: Record<string, string> = {},
  host: string = HOST,
) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return app.request(`http://${host}/api/intake`, {
    method: "POST",
    body: raw,
    headers: {
      host,
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      origin: EXT_ORIGIN,
      ...headers,
    },
  });
}

const VALID = { url: "https://jobs.example.com/react-dev", title: "React Developer", text: POST };

async function settle(repo: JobRepo, id: number): Promise<void> {
  await vi.waitFor(() => expect(repo.get(id)?.state).not.toBe("new"), { timeout: 2000 });
}

describe("POST /api/intake", () => {
  test("a valid token from the extension origin creates a job and answers 202", async () => {
    const { app, repo, ai } = setup();
    const res = await intake(app, VALID);
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: number; path: string };
    expect(body.path).toBe(`/jobs/${body.jobId}`);
    expect(repo.get(body.jobId)?.sourceUrl).toBe(VALID.url);
    await settle(repo, body.jobId);
    expect(ai.triaged[0]).toContain(POST);
    expect(ai.triaged[0]).toContain(VALID.url);
  });

  test("the response carries CORS headers for that extension only and no credentials header", async () => {
    const { app } = setup();
    const res = await intake(app, VALID);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("vary")?.toLowerCase()).toContain("origin");
  });

  test("a request with no Origin header (not a browser page) still works with the token", async () => {
    const { app } = setup();
    const res = await app.request(`http://${HOST}/api/intake`, {
      method: "POST",
      body: JSON.stringify(VALID),
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(202);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("the selection is used instead of the page text when it is not empty", async () => {
    const { app, repo, ai } = setup();
    const res = await intake(app, { ...VALID, text: "Cookie banner and menus", selection: POST });
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: number };
    await settle(repo, jobId);
    expect(ai.triaged[0]).toContain(POST);
    expect(ai.triaged[0]).not.toContain("Cookie banner");
  });

  test("an empty selection falls back to the page text", async () => {
    const { app, repo, ai } = setup();
    const res = await intake(app, { ...VALID, selection: "   " });
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: number };
    await settle(repo, jobId);
    expect(ai.triaged[0]).toContain(POST);
  });

  test("a LinkedIn page is processed from the sent text and never fetched", async () => {
    const { app, repo, ai, fetched } = setup();
    const res = await intake(app, { ...VALID, url: "https://www.linkedin.com/jobs/view/123" });
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: number };
    await settle(repo, jobId);
    expect(ai.triaged[0]).toContain(POST);
    expect(fetched).toEqual([]);
  });

  test("a selection that is just a URL is not fetched", async () => {
    const { app, repo, fetched } = setup();
    const res = await intake(app, { url: "", title: "", text: "", selection: "https://jobs.example.com/x" });
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: number };
    await settle(repo, jobId);
    expect(fetched).toEqual([]);
  });

  test("an empty url is allowed", async () => {
    const { app } = setup();
    const res = await intake(app, { ...VALID, url: "" });
    expect(res.status).toBe(202);
  });

  test("answers before processing finishes", async () => {
    const { app, ai } = setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = ai.triage.bind(ai);
    ai.triage = async (...args) => {
      await gate;
      return original(...args);
    };
    const res = await intake(app, VALID);
    expect(res.status).toBe(202);
    release();
  });

  test("a failing pipeline run logs only the error class, never the post text, and does not crash", async () => {
    const { app, ai, repo } = setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    ai.failWith = new Error(`boom ${POST}`);
    const res = await intake(app, VALID);
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: number };
    await settle(repo, jobId);
    expect(repo.get(jobId)?.state).toBe("failed");
    expect(JSON.stringify(errors.mock.calls)).not.toContain("hr@acme.com");
  });

  test("a pipeline rejection after the 202 is caught and logged by class only", async () => {
    const { app, deps } = setup();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    // insertJob reads the new row back once; the pipeline's own lookup is the call that fails.
    const original = deps.repo.get.bind(deps.repo);
    let calls = 0;
    deps.repo.get = (id: number) => {
      calls += 1;
      if (calls > 1) throw new TypeError(`secret ${POST}`);
      return original(id);
    };
    const res = await intake(app, VALID);
    expect(res.status).toBe(202);
    await new Promise((r) => setTimeout(r, 50));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(JSON.stringify(errors.mock.calls)).not.toContain("hr@acme.com");
    expect(JSON.stringify(errors.mock.calls)).toContain("TypeError");
  });
});

describe("POST /api/intake: authentication and origin", () => {
  test("a missing token answers 401 with no detail", async () => {
    const { app, repo } = setup();
    const res = await intake(app, VALID, { authorization: "" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toMatch(/token/i);
    expect(repo.list()).toHaveLength(0);
  });

  test("a wrong token (same length) answers 401", async () => {
    const { app, repo } = setup();
    const res = await intake(app, VALID, { authorization: `Bearer ${"cd".repeat(32)}` });
    expect(res.status).toBe(401);
    expect(repo.list()).toHaveLength(0);
  });

  test("a token of a different length answers 401", async () => {
    const { app } = setup();
    expect((await intake(app, VALID, { authorization: `Bearer ${"ab".repeat(31)}` })).status).toBe(401);
    expect((await intake(app, VALID, { authorization: `Bearer ${TOKEN}00` })).status).toBe(401);
  });

  test("a wrong auth scheme answers 401", async () => {
    const { app } = setup();
    expect((await intake(app, VALID, { authorization: `Basic ${TOKEN}` })).status).toBe(401);
    expect((await intake(app, VALID, { authorization: TOKEN })).status).toBe(401);
  });

  test("no extension token configured answers 401 even for an empty bearer", async () => {
    const { app } = setup({ token: null });
    expect((await intake(app, VALID, { authorization: "Bearer " })).status).toBe(401);
    expect((await intake(app, VALID)).status).toBe(401);
  });

  test("a regenerated token takes effect and the old one stops working", async () => {
    const { app, paths } = setup();
    const fresh = generateExtensionToken();
    const secrets = loadSecrets(paths);
    if (secrets === null) throw new Error("secrets missing");
    saveSecrets(paths, { ...secrets, extensionToken: fresh });
    expect((await intake(app, VALID)).status).toBe(401);
    expect((await intake(app, VALID, { authorization: `Bearer ${fresh}` })).status).toBe(202);
  });

  test("a web page origin with a valid token answers 403 and creates nothing", async () => {
    const { app, repo } = setup();
    const res = await intake(app, VALID, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(repo.list()).toHaveLength(0);
  });

  test("the app's own web origin is not accepted on this route either", async () => {
    const { app } = setup();
    expect((await intake(app, VALID, { origin: `http://${HOST}` })).status).toBe(403);
  });

  test.each([
    `chrome-extension://${"a".repeat(31)}`,
    `chrome-extension://${"a".repeat(33)}`,
    `chrome-extension://${"q".repeat(32)}`,
    `chrome-extension://${"A".repeat(32)}`,
    `chrome-extension://${"a".repeat(32)}/`,
    `moz-extension://${"a".repeat(32)}`,
    "null",
  ])("a malformed extension origin (%s) answers 403", async (origin) => {
    const { app } = setup();
    expect((await intake(app, VALID, { origin })).status).toBe(403);
  });

  test("the Host guard still applies", async () => {
    const { app } = setup();
    const res = await intake(app, VALID, {}, "evil.example:4477");
    expect(res.status).toBe(403);
  });

  test("localhost is an accepted host", async () => {
    const { app } = setup();
    expect((await intake(app, VALID, {}, "localhost:4477")).status).toBe(202);
  });

  test("the CSRF exemption is only for this route: another POST from the extension origin is still refused", async () => {
    const { app } = setup();
    const res = await app.request(`http://${HOST}/jobs`, {
      method: "POST",
      body: "text=hi",
      headers: {
        host: HOST,
        origin: EXT_ORIGIN,
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/x-www-form-urlencoded",
      },
    });
    expect(res.status).toBe(403);
  });

  test("error responses for an extension origin carry its CORS header so the extension can read the status", async () => {
    const { app } = setup();
    const res = await intake(app, VALID, { authorization: "" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
  });
});

describe("OPTIONS /api/intake", () => {
  function preflight(app: App, origin: string | null) {
    return app.request(`http://${HOST}/api/intake`, {
      method: "OPTIONS",
      headers: {
        host: HOST,
        ...(origin === null ? {} : { origin }),
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
  }

  test("an extension origin gets the allowed method and headers, with no credentials", async () => {
    const { app } = setup();
    const res = await preflight(app, EXT_ORIGIN);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toBe("POST");
    const allowed = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowed).toContain("authorization");
    expect(allowed).toContain("content-type");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("a web origin gets no CORS headers", async () => {
    const { app } = setup();
    const res = await preflight(app, "https://evil.example");
    expect(res.status).toBe(403);
    expect([...res.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
  });

  test("no origin gets no CORS headers", async () => {
    const { app } = setup();
    const res = await preflight(app, null);
    expect([...res.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
  });

  test("the Host guard still applies to preflight", async () => {
    const { app } = setup();
    const res = await app.request("http://evil.example:4477/api/intake", {
      method: "OPTIONS",
      headers: { host: "evil.example:4477", origin: EXT_ORIGIN },
    });
    expect(res.status).toBe(403);
  });
});

describe("POST /api/intake: validation and limits", () => {
  test("a text field over 50,000 characters answers 413", async () => {
    const { app, repo } = setup();
    const res = await intake(app, { ...VALID, text: "x".repeat(50_001) });
    expect(res.status).toBe(413);
    expect(repo.list()).toHaveLength(0);
  });

  test("a selection over 50,000 characters answers 413", async () => {
    const { app } = setup();
    const res = await intake(app, { ...VALID, selection: "x".repeat(50_001) });
    expect(res.status).toBe(413);
  });

  test("each field may be exactly 50,000 characters (combined body under the cap)", async () => {
    const { app } = setup();
    const res = await intake(app, { url: "", title: "", text: "a".repeat(50_000), selection: "b".repeat(50_000) });
    expect(res.status).toBe(202);
  });

  test("a combined body over 120 KB answers 413 even when each field is within its limit", async () => {
    const { app, repo } = setup();
    const res = await intake(app, {
      url: "",
      title: "",
      text: "a".repeat(50_000),
      selection: "b".repeat(50_000),
      extra: "c".repeat(30_000),
    });
    expect(res.status).toBe(413);
    expect(repo.list()).toHaveLength(0);
  });

  test("a body over the cap without a Content-Length header is refused too", async () => {
    const { app } = setup();
    const big = new TextEncoder().encode(JSON.stringify({ ...VALID, extra: "c".repeat(130_000) }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(big);
        controller.close();
      },
    });
    const res = await app.request(`http://${HOST}/api/intake`, {
      method: "POST",
      body: stream,
      duplex: "half",
      headers: {
        host: HOST,
        origin: EXT_ORIGIN,
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
    } as RequestInit);
    expect(res.status).toBe(413);
  });

  test("an unauthenticated oversized body gets 401, not 413", async () => {
    const { app } = setup();
    const res = await intake(app, { ...VALID, extra: "c".repeat(130_000) }, { authorization: "" });
    expect(res.status).toBe(401);
  });

  test.each([
    ["not JSON", "{nope"],
    ["not an object", "[]"],
    ["missing text", JSON.stringify({ url: "", title: "" })],
    ["text is not a string", JSON.stringify({ url: "", title: "", text: 5 })],
    ["javascript url", JSON.stringify({ ...VALID, url: "javascript:alert(1)" })],
    ["file url", JSON.stringify({ ...VALID, url: "file:///etc/passwd" })],
    ["url that is not a url", JSON.stringify({ ...VALID, url: "not a url" })],
    ["title over 500 characters", JSON.stringify({ ...VALID, title: "t".repeat(501) })],
    ["empty text and no selection", JSON.stringify({ url: "", title: "", text: "   " })],
  ])("%s answers 400", async (_name, body) => {
    const { app, repo } = setup();
    const res = await intake(app, body);
    expect(res.status).toBe(400);
    expect(repo.list()).toHaveLength(0);
  });

  test("a wrong content type answers 415", async () => {
    const { app } = setup();
    const res = await intake(app, JSON.stringify(VALID), { "content-type": "text/plain" });
    expect(res.status).toBe(415);
  });
});

describe("POST /api/intake: rate limit", () => {
  test("the 31st request in a minute answers 429, and the limit resets after the minute", async () => {
    let now = new Date("2026-12-04T10:00:00Z").getTime();
    const { app } = setup({ now: () => new Date(now) });
    for (let i = 0; i < 30; i += 1) {
      const res = await intake(app, { ...VALID, text: `${POST} ${i}` });
      expect(res.status).toBe(202);
    }
    const limited = await intake(app, VALID);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    now += 61_000;
    expect((await intake(app, { ...VALID, text: `${POST} later` })).status).toBe(202);
  });

  test("requests with a wrong token do not use up the limit", async () => {
    const { app } = setup();
    for (let i = 0; i < 40; i += 1) {
      expect((await intake(app, VALID, { authorization: `Bearer ${"cd".repeat(32)}` })).status).toBe(401);
    }
    expect((await intake(app, VALID)).status).toBe(202);
  });
});
