import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import { ensureSignedIn, type SignInDeps } from "../../src/accounts/siteAccount.js";
import { Vault } from "../../src/accounts/vault.js";
import type { MailSource, VerificationMail } from "../../src/accounts/verification.js";
import type { Ai, FormAnswers, Triage } from "../../src/ai/types.js";
import { launchTestBrowser } from "../../src/browser/browser.js";
import { resolvePaths } from "../../src/config/paths.js";
import type { Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, type Settings } from "../../src/config/settings.js";
import { findApplicationForm, isBlocker } from "../../src/forms/discover.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import type { Blocker } from "../../src/forms/types.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";
import { startFixtureServer } from "../helpers/fixtureServer.js";

const HOST = "127.0.0.1";
const GMAIL = "me@example.com";
const SAVED_PASSWORD = "Saved-Pa55word-for-tests!";
const CODE = "482913";

const secrets: Secrets = {
  anthropicApiKey: "sk-ant-test-key",
  gmailAddress: GMAIL,
  gmailAppPassword: "gmail-app-password-x",
};

const profile: Profile = { ...emptyProfile(), fullName: "Asha Rao", email: "asha@example.com", phone: "+91 98765 43210" };

const job: Triage = {
  company: "Acme",
  role: "Engineer",
  location: "Pune",
  isRemote: false,
  contactEmails: [],
  applyUrls: [],
  requirements: [],
  fitScore: 80,
  fitReason: "good",
  resumeId: null,
  postText: "Acme is hiring an Engineer.",
};

class FakeAi implements Ai {
  fieldCalls: FieldDescriptor[][] = [];
  async triage(): Promise<Triage> {
    throw new Error("not used");
  }
  async writeEmail(): Promise<never> {
    throw new Error("not used");
  }
  async answerFormFields(fields: FieldDescriptor[]): Promise<FormAnswers> {
    this.fieldCalls.push(fields);
    return { answers: [] };
  }
}

class FakeMail implements MailSource {
  mails: VerificationMail[] = [];
  sinceArgs: Date[] = [];
  async fetchSince(since: Date): Promise<VerificationMail[]> {
    this.sinceArgs.push(since);
    return this.mails;
  }
}

function codeMail(): VerificationMail {
  return {
    from: "Acme Careers <no-reply@myworkday.com>",
    subject: "Verify your account",
    text: `Your verification code is ${CODE}.`,
    html: null,
    date: new Date(),
  };
}

describe("ensureSignedIn", () => {
  let server: Awaited<ReturnType<typeof startFixtureServer>>;
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>;
  let page: Page;
  let tmp: string;
  let vault: Vault;
  let postsWhenVaultWasSet: number[];
  let mail: FakeMail;
  let ai: FakeAi;
  let consoleSpies: ReturnType<typeof vi.spyOn>[];

  beforeAll(async () => {
    server = await startFixtureServer();
    browser = await launchTestBrowser();
  });

  afterAll(async () => {
    await browser.close();
    await server.close();
  });

  beforeEach(async () => {
    server.submissions.length = 0;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-site-account-"));
    postsWhenVaultWasSet = [];
    // Records how many requests the site had seen when a login was stored.
    class RecordingVault extends Vault {
      override set(host: string, username: string, password: string): void {
        postsWhenVaultWasSet.push(server.submissions.length);
        super.set(host, username, password);
      }
    }
    vault = new RecordingVault(resolvePaths(tmp));
    mail = new FakeMail();
    ai = new FakeAi();
    consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    page = await browser.context.newPage();
  });

  afterEach(async () => {
    await page.close();
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function deps(settings: Partial<Settings> = {}): SignInDeps {
    return {
      vault,
      mail,
      profile,
      secrets,
      ai,
      job,
      settings: { ...DEFAULT_SETTINGS, practiceMode: false, allowAccountCreation: true, ...settings },
      verification: { timeoutMs: 60, pollMs: 5 },
    };
  }

  async function blockerAt(sitePath: string): Promise<Blocker> {
    const result = await findApplicationForm(page, server.url(sitePath));
    if (!isBlocker(result)) throw new Error(`expected a blocker at ${sitePath}`);
    return result;
  }

  const postsTo = (sitePath: string) => server.submissions.filter((s) => s.path === sitePath);

  async function expectOnApplicationForm(): Promise<void> {
    expect(await page.locator("h1").innerText()).toMatch(/Apply for/);
    expect(await page.locator('input[name="full_name"]').count()).toBe(1);
  }

  /** Nothing the user can see or a log can hold may carry the password. */
  function expectNoLeak(password: string, ...values: unknown[]): void {
    const haystack = JSON.stringify([
      values,
      ai.fieldCalls,
      consoleSpies.map((spy) => spy.mock.calls),
    ]);
    expect(haystack).not.toContain(password);
  }

  describe("saved login", () => {
    it("fills the saved login and reaches the application form", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login.html");
      expect(blocker.kind).toBe("login");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      const posts = postsTo("/account-login.html");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.fields).toEqual({ email: "saved@example.com", password: SAVED_PASSWORD });
      await expectOnApplicationForm();
      expect(ai.fieldCalls).toHaveLength(0);
      expectNoLeak(SAVED_PASSWORD, result);
    });

    it("reports login_failed when the site rejects the login", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login-reject.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(postsTo("/account-login-reject.html")).toHaveLength(1);
      expectNoLeak(SAVED_PASSWORD, result);
    });

    it("follows the sign-in link from a one-password sign-up page instead of typing the saved login into it", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-register-single-password.html");
      expect(blocker.kind).toBe("register");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(postsTo("/account-register-single-password.html")).toHaveLength(0);
      expect(postsTo("/account-login.html")).toHaveLength(1);
      expectNoLeak(SAVED_PASSWORD, result);
    });

    it("never logs in during practice mode", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login.html");

      const result = await ensureSignedIn(page, blocker, deps({ practiceMode: true }));

      expect(result).toEqual({ ok: false, reason: "practice_mode" });
      expect(server.submissions).toHaveLength(0);
    });

    it("signs in from a registration page when a login is already saved", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-register.html");
      expect(blocker.kind).toBe("register");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(postsTo("/account-register.html")).toHaveLength(0);
      expect(postsTo("/account-login.html")).toHaveLength(1);
      await expectOnApplicationForm();
    });
  });

  describe("registration", () => {
    it("registers, types the mailed code and stores the login before submitting", async () => {
      mail.mails = [codeMail()];
      const blocker = await blockerAt("/account-register.html");
      expect(blocker.kind).toBe("register");
      const before = Date.now();

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      const saved = vault.get(HOST);
      expect(saved?.username).toBe(GMAIL);
      expect(saved?.password).toHaveLength(20);
      const password = saved?.password ?? "";

      // The login was written before the site saw the registration.
      expect(postsWhenVaultWasSet).toEqual([0]);

      const registration = postsTo("/account-register.html");
      expect(registration).toHaveLength(1);
      expect(registration[0]?.fields).toEqual({
        first_name: "Asha",
        last_name: "Rao",
        email: GMAIL,
        password,
        confirm: password,
      });

      // The code went into the visible input, not the hidden or decoy ones.
      const verification = postsTo("/account-verify.html");
      expect(verification).toHaveLength(1);
      expect(verification[0]?.fields).toEqual({
        otp_decoy: "",
        verification_token: "server-side-token",
        code: CODE,
      });

      // Mail is only accepted from after the registration started (with a little clock slack).
      expect(mail.sinceArgs.length).toBeGreaterThan(0);
      for (const since of mail.sinceArgs) expect(since.getTime()).toBeGreaterThan(before - 120_000);
      expect(since0(mail)).toBeLessThanOrEqual(Date.now());

      await expectOnApplicationForm();
      // The AI never saw a password field, and no first/last name needed it at all.
      expect(ai.fieldCalls).toHaveLength(0);
      expectNoLeak(password, result);
    });

    it("follows the Create account link on a login page", async () => {
      mail.mails = [codeMail()];
      vault.set("other.example.com", "someone@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login.html");
      expect(blocker.kind).toBe("login");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(postsTo("/account-login.html")).toHaveLength(0);
      expect(postsTo("/account-register.html")).toHaveLength(1);
      expect(vault.get(HOST)?.username).toBe(GMAIL);
      await expectOnApplicationForm();
    });

    it("opens a verification link in the same page", async () => {
      mail.mails = [
        {
          from: "no-reply@myworkday.com",
          subject: "Confirm your email",
          text: "Open https://wd1.myworkday.com/verify/account?token=abc123 to activate.",
          html: null,
          date: new Date(),
        },
      ];
      const formHtml = fs.readFileSync(path.resolve("tests/fixtures/sites/account-form.html"), "utf8");
      const requested: string[] = [];
      await page.route("https://wd1.myworkday.com/**", (route) => {
        requested.push(route.request().url());
        return route.fulfill({ status: 200, contentType: "text/html", body: formHtml });
      });
      const blocker = await blockerAt("/account-register-link.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(requested).toEqual(["https://wd1.myworkday.com/verify/account?token=abc123"]);
      expect(page.url()).toBe("https://wd1.myworkday.com/verify/account?token=abc123");
      await expectOnApplicationForm();
    });

    it("signs in with the new login when the site shows a sign-in page after registering", async () => {
      const blocker = await blockerAt("/account-register-signin.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      const password = vault.get(HOST)?.password ?? "";
      expect(postsTo("/account-register-signin.html")).toHaveLength(1);
      const signIn = postsTo("/account-login.html");
      expect(signIn).toHaveLength(1);
      expect(signIn[0]?.fields).toEqual({ email: GMAIL, password });
      await expectOnApplicationForm();
      expectNoLeak(password, result);
    });

    it("reports verification_timeout when no mail arrives, keeping the stored login", async () => {
      const blocker = await blockerAt("/account-register.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "verification_timeout" });
      const password = vault.get(HOST)?.password ?? "";
      expect(password).toHaveLength(20);
      expect(postsTo("/account-verify.html")).toHaveLength(0);
      expectNoLeak(password, result);
    });

    it("ignores a code from an unknown sender", async () => {
      mail.mails = [{ ...codeMail(), from: "scam@evil.example" }];
      const blocker = await blockerAt("/account-register.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "verification_timeout" });
      expect(postsTo("/account-verify.html")).toHaveLength(0);
    });

    it("stops with a question instead of registering when a required field is unknown", async () => {
      const blocker = await blockerAt("/account-register-extra.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "registration_incomplete" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toEqual([]);
      // Only the unknown field went to the AI: no email, no password, no confirm field.
      expect(ai.fieldCalls.map((fields) => fields.map((f) => f.id))).toEqual([["salary"]]);
    });

    it("never registers in practice mode", async () => {
      const blocker = await blockerAt("/account-register.html");

      const result = await ensureSignedIn(page, blocker, deps({ practiceMode: true }));

      expect(result).toEqual({ ok: false, reason: "practice_mode" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toEqual([]);
      expect(mail.sinceArgs).toHaveLength(0);
    });

    it("does not register when account creation is off", async () => {
      const registerPage = await blockerAt("/account-register.html");
      const loginPage = await blockerAt("/account-login.html");

      const fromRegister = await ensureSignedIn(page, registerPage, deps({ allowAccountCreation: false }));
      await page.goto(server.url("/account-login.html"));
      const fromLogin = await ensureSignedIn(page, loginPage, deps({ allowAccountCreation: false }));

      expect(fromRegister).toEqual({ ok: false, reason: "account_creation_disabled" });
      expect(fromLogin).toEqual({ ok: false, reason: "account_creation_disabled" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toEqual([]);
    });

    it("gives up when a login page has no way to create an account", async () => {
      const blocker = await blockerAt("/account-login-nolink.html");
      expect(blocker.kind).toBe("login");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toEqual([]);
    });
  });

  describe("passwords stay on their own site", () => {
    // 127.0.0.1 and localhost are two origins on the one fixture server port.
    const OTHER_ORIGIN = /^http:\/\/localhost:/;
    let requests: { url: string; body: string }[];

    beforeEach(() => {
      requests = [];
      page.on("request", (request) => {
        requests.push({ url: request.url(), body: request.postData() ?? "" });
      });
    });

    const expectNoPasswordSent = (password: string) => {
      expect(JSON.stringify(requests)).not.toContain(password);
      expect(server.submissions.map((s) => JSON.stringify(s.fields)).join()).not.toContain(password);
    };

    it("never types the saved password into a cross-origin iframe", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      await page.goto(server.url("/account-iframe-login.html"));
      await page.locator("iframe#embedded").waitFor();
      await page.frameLocator("iframe#embedded").locator("#password").waitFor();
      const blocker: Blocker = { kind: "login", url: page.url(), detail: "x" };

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      const embedded = page.frameLocator("iframe#embedded");
      expect(await embedded.locator("#password").inputValue()).toBe("");
      expect(await embedded.locator("#email").inputValue()).toBe("");
      expect(server.submissions).toHaveLength(0);
      expectNoPasswordSent(SAVED_PASSWORD);
      expectNoLeak(SAVED_PASSWORD, result);
    });

    it("does not follow a Create account link to another origin", async () => {
      const blocker = await blockerAt("/account-login-offsite-link.html");
      expect(blocker.kind).toBe("login");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(requests.filter((r) => OTHER_ORIGIN.test(r.url))).toEqual([]);
      expect(page.url()).toBe(server.url("/account-login-offsite-link.html"));
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toEqual([]);
      expect(mail.sinceArgs).toHaveLength(0);
    });

    it("does not follow a Sign in link to another origin and keeps the saved password home", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-register-offsite-link.html");
      expect(blocker.kind).toBe("register");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(requests.filter((r) => OTHER_ORIGIN.test(r.url))).toEqual([]);
      expect(server.submissions).toHaveLength(0);
      expectNoPasswordSent(SAVED_PASSWORD);
    });

    it("stops with cross_site_redirect when a submit lands on another origin", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login-redirect.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "cross_site_redirect" });
      // One login went to the site; the sign-in form on the other origin was never touched.
      expect(server.submissions.map((s) => s.path)).toEqual(["/account-login-redirect.html"]);
      expect(page.url()).toMatch(OTHER_ORIGIN);
      expect(await page.locator("#password").inputValue()).toBe("");
      expect(await page.locator("#email").inputValue()).toBe("");
      expect(mail.sinceArgs).toHaveLength(0);
      expectNoLeak(SAVED_PASSWORD, result);
    });

    it("stops with cross_site_redirect after a registration that lands on another origin", async () => {
      const otherLogin = `http://localhost:${new URL(server.url("/")).port}/account-login.html`;
      await page.route("**/account-register.html", (route, request) =>
        request.method() === "POST"
          ? route.fulfill({ status: 302, headers: { location: otherLogin } })
          : route.fallback(),
      );
      const blocker = await blockerAt("/account-register.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "cross_site_redirect" });
      const password = vault.get(HOST)?.password ?? "";
      expect(password).toHaveLength(20);
      expect(page.url()).toMatch(OTHER_ORIGIN);
      expect(await page.locator("#password").inputValue()).toBe("");
      expect(postsTo("/account-login.html")).toHaveLength(0);
      expect(mail.sinceArgs).toHaveLength(0);
      expectNoLeak(password, result);
    });
  });

  describe("verification step", () => {
    it("does not wait for mail on a form with postal and country code fields (after login)", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login-codes.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(mail.sinceArgs).toHaveLength(0);
      expect(await page.locator("h1").innerText()).toMatch(/Apply for/);
      expect(postsTo("/account-form-codes.html")).toHaveLength(0);
    });

    it("does not wait for mail on a form with postal and country code fields (after registering)", async () => {
      const blocker = await blockerAt("/account-register-codes.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(mail.sinceArgs).toHaveLength(0);
      expect(postsTo("/account-form-codes.html")).toHaveLength(0);
      expect(vault.get(HOST)?.username).toBe(GMAIL);
    });

    it("never clicks Submit application as the verify button", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      mail.mails = [codeMail()];
      const blocker = await blockerAt("/account-login-apply.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "verification_failed" });
      expect(postsTo("/account-verify-apply.html")).toHaveLength(0);
      expect(server.submissions.map((s) => s.path)).toEqual(["/account-login-apply.html"]);
      expect(await page.locator("#code").inputValue()).toBe("");
    });
  });

  describe("CAPTCHA", () => {
    it("stops on a captcha blocker", async () => {
      const blocker = await blockerAt("/account-register-captcha.html");
      expect(blocker.kind).toBe("captcha");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "captcha" });
      expect(server.submissions).toHaveLength(0);
    });

    it("notices a captcha on a page it was told was a login or registration page", async () => {
      await page.goto(server.url("/account-register-captcha.html"));
      const registerBlocker: Blocker = { kind: "register", url: page.url(), detail: "x" };
      const onRegister = await ensureSignedIn(page, registerBlocker, deps());

      await page.goto(server.url("/account-login-captcha.html"));
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const loginBlocker: Blocker = { kind: "login", url: page.url(), detail: "x" };
      const onLogin = await ensureSignedIn(page, loginBlocker, deps());

      expect(onRegister).toEqual({ ok: false, reason: "captcha" });
      expect(onLogin).toEqual({ ok: false, reason: "captcha" });
      expect(server.submissions).toHaveLength(0);
    });

    it("stops when the page after the submit shows a captcha", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login-then-captcha.html");

      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "captcha" });
      expect(postsTo("/account-login-then-captcha.html")).toHaveLength(1);
    });
  });

  describe("sign-in details (minor fixes)", () => {
    it("never clicks a default-submit button to find the sign-up page (M2)", async () => {
      await page.goto(server.url("/account-login-default-button.html"));
      const blocker: Blocker = { kind: "login", url: page.url(), detail: "x" };
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(server.submissions).toHaveLength(0);
    });

    it("registers in the sign-up form, not the sign-in form next to it (M3)", async () => {
      const blocker = await blockerAt("/account-side-by-side.html");
      await ensureSignedIn(page, blocker, deps());

      expect(postsTo("/account-side-login.html")).toHaveLength(0);
      const posts = postsTo("/account-side-register.html");
      expect(posts).toHaveLength(1);
      const password = vault.get(HOST)?.password ?? "missing";
      expect(posts[0]?.fields).toMatchObject({ email: GMAIL, password, confirm: password });
    });

    it("logs in with the sign-in form when a saved login exists (M3)", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker: Blocker = { kind: "login", url: server.url("/account-side-by-side.html"), detail: "x" };
      await page.goto(server.url("/account-side-by-side.html"));
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: true });
      expect(postsTo("/account-side-register.html")).toHaveLength(0);
      expect(postsTo("/account-side-login.html")[0]?.fields).toEqual({
        login_email: "saved@example.com",
        login_password: SAVED_PASSWORD,
      });
    });

    it("logs the class name of an unexpected error, never its message (M4)", async () => {
      vi.spyOn(vault, "get").mockImplementation(() => {
        throw new RangeError("secret-detail-in-message");
      });
      const blocker = await blockerAt("/account-login.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result.ok).toBe(false);
      const logged = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls));
      expect(logged).toContain("RangeError");
      expect(logged).not.toContain("secret-detail-in-message");
    });
  });

  describe("never applies from the sign-in code (I2)", () => {
    it("does not click Submit application on a registration form", async () => {
      const blocker = await blockerAt("/account-register-apply.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result.ok).toBe(false);
      expect(server.submissions).toHaveLength(0);
    });

    it("does not click a button whose aria-label names the application", async () => {
      const blocker = await blockerAt("/account-register-aria-apply.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result.ok).toBe(false);
      expect(server.submissions).toHaveLength(0);
    });

    it("does not click a login button whose value says apply", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-login-apply-button.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "login_failed" });
      expect(server.submissions).toHaveLength(0);
    });

    it("stops with combined_application_form when the sign-up form has a file input", async () => {
      const blocker = await blockerAt("/account-register-upload.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "combined_application_form" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toHaveLength(0);
      expect(ai.fieldCalls).toHaveLength(0);
    });

    it("stops with combined_application_form when the sign-up form has more than 8 fields", async () => {
      const blocker = await blockerAt("/account-register-long.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "combined_application_form" });
      expect(server.submissions).toHaveLength(0);
      expect(vault.list()).toHaveLength(0);
    });

    it("stops with combined_application_form before typing a saved login into such a form", async () => {
      vault.set(HOST, "saved@example.com", SAVED_PASSWORD);
      const blocker = await blockerAt("/account-register-upload.html");
      const result = await ensureSignedIn(page, blocker, deps());

      expect(result).toEqual({ ok: false, reason: "combined_application_form" });
      expect(server.submissions).toHaveLength(0);
      expect(await page.locator("#password").inputValue()).toBe("");
    });
  });
});

function since0(mail: FakeMail): number {
  return (mail.sinceArgs[0] ?? new Date(0)).getTime();
}
