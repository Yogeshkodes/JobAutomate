import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MailReadError, type MailSource } from "../src/accounts/verification.js";
import { SetupRequiredError, type Ai } from "../src/ai/types.js";
import type { EmailSender } from "../src/apply/emailSender.js";
import type { Secrets } from "../src/config/secrets.js";
import { launchAppBrowser } from "../src/browser/browser.js";
import { resolvePaths } from "../src/config/paths.js";
import { DEFAULT_SETTINGS } from "../src/config/settings.js";
import type { JobInput } from "../src/intake/intake.js";
import { emptyProfile } from "../src/profile/schema.js";
import {
  DEFAULT_PORT,
  SETUP_REQUIRED_MESSAGE,
  createAppBrowser,
  createFetchFn,
  createServices,
  parsePort,
  type ServiceFactories,
} from "../src/wiring.js";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

const input: JobInput = { kind: "text", text: "Hiring an engineer", url: null };
const mail = {
  to: "hr@acme.com",
  subject: "Application",
  body: "Hello",
  attachment: { filename: "r.pdf", path: "/tmp/r.pdf" },
};

function fakeFactories() {
  const ai: Ai = {
    triage: vi.fn<Ai["triage"]>().mockRejectedValue(new Error("fake triage")),
    writeEmail: vi.fn<Ai["writeEmail"]>().mockRejectedValue(new Error("fake write")),
    answerFormFields: vi.fn<Ai["answerFormFields"]>().mockRejectedValue(new Error("fake form")),
  };
  const sender: EmailSender = { send: vi.fn<EmailSender["send"]>().mockResolvedValue({ messageId: "<id>" }) };
  const inbox: MailSource = { fetchSince: vi.fn<MailSource["fetchSince"]>().mockResolvedValue([]) };
  const factories: ServiceFactories = {
    makeAi: vi.fn<ServiceFactories["makeAi"]>(() => ai),
    makeSender: vi.fn<ServiceFactories["makeSender"]>(() => sender),
    makeMail: vi.fn<ServiceFactories["makeMail"]>(() => inbox),
  };
  return { ai, sender, inbox, factories };
}

describe("createServices", () => {
  test("before secrets exist, the AI and the sender refuse with 'Finish setup first'", async () => {
    const { factories } = fakeFactories();
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.ai.triage(input, emptyProfile())).rejects.toBeInstanceOf(SetupRequiredError);
    await expect(
      services.ai.writeEmail(
        {
          company: "",
          role: "",
          location: null,
          isRemote: false,
          contactEmails: [],
          applyUrls: [],
          requirements: [],
          fitScore: 0,
          fitReason: "",
          resumeId: null,
          postText: "",
        },
        emptyProfile(),
        "Main",
      ),
    ).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    await expect(services.sender.send(mail)).rejects.toThrow(SETUP_REQUIRED_MESSAGE);
    expect(factories.makeAi).not.toHaveBeenCalled();
    expect(factories.makeSender).not.toHaveBeenCalled();
  });

  test("saving secrets swaps in the real AI and sender without a restart", async () => {
    const { sender, factories } = fakeFactories();
    const services = createServices(null, () => ({ ...emptyProfile(), fullName: "Jane Doe" }), () => DEFAULT_SETTINGS, factories);

    services.onSecretsChanged(secrets);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
    await expect(services.sender.send(mail)).resolves.toEqual({ messageId: "<id>" });
    expect(sender.send).toHaveBeenCalledWith(mail);
    expect(factories.makeAi).toHaveBeenCalledWith(secrets, expect.any(Function));
    expect(factories.makeSender).toHaveBeenCalledWith(secrets, "Jane Doe");
  });

  test("starts with the real services when secrets already exist", async () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.ai.triage(input, emptyProfile())).rejects.toThrow("fake triage");
  });

  test("rebuilding after a second save uses the newest secrets", () => {
    const { factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);
    const next = { ...secrets, gmailAppPassword: "new password" };

    services.onSecretsChanged(next);

    expect(factories.makeSender).toHaveBeenLastCalledWith(next, "");
  });
});

describe("createFetchFn", () => {
  test("never follows redirects and passes the abort signal through", async () => {
    const res = { ok: false, status: 302, text: async () => "" };
    const impl = vi.fn(async () => res);
    const signal = new AbortController().signal;

    await expect(createFetchFn(impl)("https://example.com/job", { signal })).resolves.toBe(res);

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual", signal });
  });

  test("works without a signal", async () => {
    const impl = vi.fn(async () => ({ ok: true, status: 200, text: async () => "hi" }));

    await createFetchFn(impl)("https://example.com/job");

    expect(impl).toHaveBeenCalledWith("https://example.com/job", { redirect: "manual" });
  });
});

describe("parsePort", () => {
  test("defaults to 4477 when unset or blank", () => {
    expect(parsePort(undefined)).toBe(DEFAULT_PORT);
    expect(parsePort("  ")).toBe(DEFAULT_PORT);
  });

  test("accepts a valid port", () => {
    expect(parsePort("5000")).toBe(5000);
  });

  test.each(["0", "65536", "abc", "-1", "12.5", "99999999"])("rejects %s", (raw) => {
    expect(() => parsePort(raw)).toThrow(/JOBAUTOMATE_PORT/);
  });
});

describe("inbox reader", () => {
  test("is never built without secrets, and reading refuses until they exist", async () => {
    const { factories } = fakeFactories();
    const services = createServices(null, emptyProfile, () => DEFAULT_SETTINGS, factories);

    await expect(services.mail.fetchSince(new Date())).rejects.toBeInstanceOf(MailReadError);
    expect(factories.makeMail).not.toHaveBeenCalled();
  });

  test("is built from the secrets at hand and rebuilt when they change", async () => {
    const { inbox, factories } = fakeFactories();
    const services = createServices(secrets, emptyProfile, () => DEFAULT_SETTINGS, factories);
    const since = new Date("2026-01-01T00:00:00Z");

    await services.mail.fetchSince(since, {});
    expect(factories.makeMail).toHaveBeenLastCalledWith(secrets);
    expect(inbox.fetchSince).toHaveBeenCalledWith(since, {});

    const next = { ...secrets, gmailAppPassword: "new password" };
    services.onSecretsChanged(next);
    await services.mail.fetchSince(since);
    expect(factories.makeMail).toHaveBeenLastCalledWith(next);
  });
});

type FakePage = { close: ReturnType<typeof vi.fn>; isClosed: () => boolean };

function fakeLauncher() {
  const pages: FakePage[] = [];
  const handlers: Record<string, () => void> = {};
  const context = {
    newPage: vi.fn(async () => {
      const page: FakePage = { close: vi.fn(async () => undefined), isClosed: () => false };
      pages.push(page);
      return page as unknown as Page;
    }),
    close: vi.fn(async () => undefined),
    on: vi.fn((event: string, handler: () => void) => {
      handlers[event] = handler;
    }),
  };
  const launch = vi.fn(async () => context as unknown as BrowserContext);
  return { launch, context, pages, handlers };
}

describe("createAppBrowser", () => {
  const paths = { browserProfileDir: "unused" } as never;

  test("launches nothing until the first page is asked for, then reuses one context", async () => {
    const { launch, context } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    expect(launch).not.toHaveBeenCalled();

    const first = await browser.openPage();
    const second = await browser.openPage();

    expect(launch).toHaveBeenCalledTimes(1);
    expect(context.newPage).toHaveBeenCalledTimes(2);
    expect(first.page).not.toBe(second.page);
  });

  test("asks for headless or headed from the current settings at launch time", async () => {
    const { launch } = fakeLauncher();
    let settings = { ...DEFAULT_SETTINGS, browserHeadless: true };
    const browser = createAppBrowser(paths, () => settings, launch);
    settings = { ...settings, browserHeadless: false };

    await browser.openPage();

    expect(launch).toHaveBeenCalledWith(paths, expect.objectContaining({ browserHeadless: false }));
  });

  test("two page requests at once still launch one context", async () => {
    const { launch } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);

    await Promise.all([browser.openPage(), browser.openPage()]);

    expect(launch).toHaveBeenCalledTimes(1);
  });

  test("a failed launch is not cached, so installing Chromium and retrying works", async () => {
    const { launch } = fakeLauncher();
    launch.mockRejectedValueOnce(new Error("Executable doesn't exist at C:\\secret\\chrome.exe"));
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);

    await expect(browser.openPage()).rejects.toThrow();
    await expect(browser.openPage()).resolves.toBeDefined();
    expect(launch).toHaveBeenCalledTimes(2);
  });

  test("a page's close() closes that page only", async () => {
    const { context, pages } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, async () => context as unknown as BrowserContext);

    const opened = await browser.openPage();
    await opened.close();

    expect(pages[0]?.close).toHaveBeenCalledTimes(1);
    expect(context.close).not.toHaveBeenCalled();
  });

  test("close() shuts the context, and does nothing when no browser was ever started", async () => {
    const idle = fakeLauncher();
    await createAppBrowser(paths, () => DEFAULT_SETTINGS, idle.launch).close();
    expect(idle.launch).not.toHaveBeenCalled();

    const { launch, context } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    await browser.openPage();
    await browser.close();
    await browser.close();

    expect(context.close).toHaveBeenCalledTimes(1);
    await expect(browser.openPage()).rejects.toThrow(/shut down/i);
  });

  test("when the user closes the browser window, the next job starts a fresh one", async () => {
    const { launch, handlers } = fakeLauncher();
    const browser = createAppBrowser(paths, () => DEFAULT_SETTINGS, launch);
    await browser.openPage();

    handlers["close"]?.();
    await browser.openPage();

    expect(launch).toHaveBeenCalledTimes(2);
  });
});

describe("launchAppBrowser (real Chromium, local server only)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  test("blocks service workers", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/sw.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("self.addEventListener('fetch', () => {});");
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>t</title>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-browser-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const context = await launchAppBrowser(resolvePaths(dataDir), { ...DEFAULT_SETTINGS, browserHeadless: true });
    cleanups.push(() => context.close());

    const page = await context.newPage();
    await page.goto(base + "/");
    // With service workers allowed, ready resolves at once. When blocked, it never does.
    const outcome = await page.evaluate(async () => {
      const sw = (navigator as unknown as {
        serviceWorker: { register(url: string): Promise<unknown>; ready: Promise<unknown> };
      }).serviceWorker;
      try {
        await sw.register("/sw.js");
        return await Promise.race([
          sw.ready.then(() => "ready"),
          new Promise<string>((resolve) => setTimeout(() => resolve("never-ready"), 2000)),
        ]);
      } catch {
        return "rejected";
      }
    });

    expect(outcome).not.toBe("ready");
    expect(context.serviceWorkers()).toHaveLength(0);
  }, 60_000);
});
