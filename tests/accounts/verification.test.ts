import { describe, expect, test } from "vitest";
import {
  createImapMailSource,
  extractVerification,
  registrableDomain,
  waitForVerification,
  type ImapClientLike,
  type MailQuery,
  type MailSource,
} from "../../src/accounts/verification.js";
import type { Secrets } from "../../src/config/secrets.js";

type Mail = Awaited<ReturnType<MailSource["fetchSince"]>>[number];

const mail = (over: Partial<Mail> = {}): Mail => ({
  from: "no-reply@acme.com",
  subject: "Welcome",
  text: "",
  html: null,
  date: new Date("2026-12-04T10:00:00Z"),
  ...over,
});

describe("registrableDomain", () => {
  test.each([
    ["careers.acme.com", "acme.com"],
    ["acme.com", "acme.com"],
    ["careers.acme.co.in", "acme.co.in"],
    ["jobs.acme.co.uk", "acme.co.uk"],
    ["WWW.Acme.COM:8443", "acme.com"],
    ["acme.com.", "acme.com"],
    ["localhost", "localhost"],
  ])("%s -> %s", (host, expected) => {
    expect(registrableDomain(host)).toBe(expected);
  });
});

describe("extractVerification: links that are never used (M6)", () => {
  test.each([
    "https://acme.com/unsubscribe?confirm=1",
    "https://acme.com/email/opt-out/confirm",
    "https://acme.com/optout?verify=1",
    "https://acme.com/preferences/confirm",
    "https://acme.com/privacy/confirm-consent",
  ])("ignores %s", (link) => {
    expect(extractVerification({ subject: "Account", text: `Click ${link}`, html: null }, "acme.com")).toBeNull();
  });

  test("still uses the real verification link in the same mail", () => {
    const text = "Verify: https://acme.com/verify?t=abc\nUnsubscribe: https://acme.com/unsubscribe?confirm=1";
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toEqual({
      link: "https://acme.com/verify?t=abc",
    });
    const reversed = "Unsubscribe: https://acme.com/unsubscribe?confirm=1\nVerify: https://acme.com/verify?t=abc";
    expect(extractVerification({ subject: "", text: reversed, html: null }, "acme.com")).toEqual({
      link: "https://acme.com/verify?t=abc",
    });
  });
});

describe("extractVerification: codes", () => {
  test("finds a code in plain text next to a keyword", () => {
    expect(
      extractVerification(
        { subject: "Hello", text: "Your verification code is 482913. It expires soon.", html: null },
        "careers.acme.com",
      ),
    ).toEqual({ code: "482913" });
  });

  test("finds a code in the subject", () => {
    expect(
      extractVerification({ subject: "Your one-time code: 7741", text: "", html: null }, "acme.com"),
    ).toEqual({ code: "7741" });
  });

  test("finds a code in HTML when there is no plain text", () => {
    const html = `<html><head><style>.x{width:1234567px}</style></head><body>
      <p>Use this <b>OTP</b>:</p><p style="font-size:24px"><strong>90210378</strong></p></body></html>`;
    expect(extractVerification({ subject: "Hi", text: "", html }, "acme.com")).toEqual({ code: "90210378" });
  });

  test("accepts 4 to 8 digits only", () => {
    expect(extractVerification({ subject: "", text: "verification code 123", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "verification code 123456789", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "verification code 1234", html: null }, "acme.com")).toEqual({
      code: "1234",
    });
  });

  test("ignores digits that are not near a keyword", () => {
    const text = `Your verification code is below.\n\n${"x".repeat(80)}\n\nCall us on 555123 any time.`;
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toBeNull();
  });

  test("picks the digits closest to the keyword", () => {
    const text = "Order 99887 shipped. Your code is 246810.";
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toEqual({ code: "246810" });
  });

  test("does not read digits out of a URL", () => {
    const text = "Verify your email: https://acme.com/t/20260101/track?id=5551212";
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toBeNull();
  });

  test("finds a code that comes before the keyword on the same line", () => {
    expect(extractVerification({ subject: "", text: "482913 is your verification code", html: null }, "acme.com")).toEqual({
      code: "482913",
    });
  });

  test("a code may follow its keyword on the next line, but not precede it across a line break", () => {
    expect(extractVerification({ subject: "", text: "Enter your code:\n\n77889", html: null }, "acme.com")).toEqual({
      code: "77889",
    });
    expect(extractVerification({ subject: "", text: "55443 shipped\nthe verification step", html: null }, "acme.com")).toBeNull();
  });

  test("accepts the keywords passcode, PIN and one-time", () => {
    expect(extractVerification({ subject: "", text: "Your passcode: 9921", html: null }, "acme.com")).toEqual({ code: "9921" });
    expect(extractVerification({ subject: "", text: "PIN: 4821", html: null }, "acme.com")).toEqual({ code: "4821" });
    expect(extractVerification({ subject: "", text: "Your one-time 773310", html: null }, "acme.com")).toEqual({ code: "773310" });
  });

  test("does not take 'shipping' or 'spinning' as the PIN keyword", () => {
    expect(extractVerification({ subject: "", text: "Free shipping 123456 today", html: null }, "acme.com")).toBeNull();
  });

  test("returns a 'code is' number", () => {
    expect(extractVerification({ subject: "", text: "Your code is 482913", html: null }, "acme.com")).toEqual({ code: "482913" });
  });

  test("a year-like number is still a code when nothing marks it as a date", () => {
    expect(extractVerification({ subject: "", text: "Your code is 2024", html: null }, "acme.com")).toEqual({ code: "2024" });
  });

  test("a postal code is not a verification code", () => {
    expect(extractVerification({ subject: "", text: "postal code 94105", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "Please verify. ZIP code: 94105", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "Verify your address. Zip 94105", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "Verify your address. Postcode 90210", html: null }, "acme.com")).toBeNull();
  });

  test("an Indian PIN code is a postal code, but a PIN is a code", () => {
    expect(extractVerification({ subject: "", text: "PIN code 411001", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "Pune, pincode: 411001. Verify now.", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "Your PIN code is 411001", html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: "PIN: 4821", html: null }, "acme.com")).toEqual({ code: "4821" });
  });

  test("a postal label does not stop a real code in the same mail", () => {
    const text = "Ship to postal code 94105.\nYour verification code is 118822.";
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toEqual({ code: "118822" });
  });

  test("copyright and date years are not codes", () => {
    for (const text of [
      "Verify your email.\n© 2026 Acme Inc.",
      "Verify your email.\n(c) 2026 Acme Inc.",
      "Verify your email.\nCopyright 2026 Acme",
      "Please verify by 2026-12-04",
      "Please verify by 2026/12/04",
      "Please verify on Dec 4, 2026",
      "Please verify in December 2026",
      "Please verify before 4 December 2026",
      "Verify your email. 2026 Acme Inc. All rights reserved.",
      "Verify your email. 2025-2026",
    ]) {
      expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toBeNull();
    }
  });

  test("a copyright year in HTML is not a code either", () => {
    const html = "<p>Please verify your email.</p><p>&copy; 2026 Acme Inc.</p>";
    expect(extractVerification({ subject: "", text: "", html }, "acme.com")).toBeNull();
  });

  test("a link-only mail with a copyright footer returns the link", () => {
    const text = "Please verify your email: https://careers.acme.com/verify?t=abc\n\n© 2026 Acme Inc. All rights reserved.";
    expect(extractVerification({ subject: "", text, html: null }, "careers.acme.com")).toEqual({
      link: "https://careers.acme.com/verify?t=abc",
    });
  });

  test("a mail with a keyword-anchored code and a link returns the code", () => {
    const text = "Your verification code is 482913 or open https://acme.com/verify?t=abc";
    expect(extractVerification({ subject: "", text, html: null }, "acme.com")).toEqual({ code: "482913" });
  });

  test("returns null for an unrelated mail", () => {
    expect(extractVerification({ subject: "Newsletter", text: "Jobs for you", html: "<p>Jobs</p>" }, "acme.com")).toBeNull();
  });
});

describe("extractVerification: links", () => {
  const text = (url: string) => `Please confirm your address: ${url}`;

  test("returns an https link on the site's domain with verify/confirm/activate", () => {
    expect(
      extractVerification(
        { subject: "", text: text("https://careers.acme.com/account/verify?token=abc"), html: null },
        "careers.acme.com",
      ),
    ).toEqual({ link: "https://careers.acme.com/account/verify?token=abc" });
  });

  test("matches a sibling subdomain of the same registrable domain", () => {
    expect(
      extractVerification(
        { subject: "", text: text("https://mail.acme.com/confirm/xyz"), html: null },
        "careers.acme.com",
      ),
    ).toEqual({ link: "https://mail.acme.com/confirm/xyz" });
  });

  test("works for second-level suffixes like acme.co.in", () => {
    expect(
      extractVerification(
        { subject: "", text: text("https://id.acme.co.in/activate?u=1"), html: null },
        "careers.acme.co.in",
      ),
    ).toEqual({ link: "https://id.acme.co.in/activate?u=1" });
  });

  test("ignores a link to another domain", () => {
    expect(
      extractVerification({ subject: "", text: text("https://evil.example.org/verify?token=abc"), html: null }, "acme.com"),
    ).toBeNull();
  });

  test("ignores look-alike hosts", () => {
    for (const url of [
      "https://notacme.com/verify",
      "https://acme.com.evil.org/verify",
      "https://acme.com@evil.org/verify",
    ]) {
      expect(extractVerification({ subject: "", text: text(url), html: null }, "acme.com")).toBeNull();
    }
  });

  test("ignores http links and links without verify/confirm/activate", () => {
    expect(extractVerification({ subject: "", text: text("http://acme.com/verify?t=1"), html: null }, "acme.com")).toBeNull();
    expect(extractVerification({ subject: "", text: text("https://acme.com/unsubscribe?t=1"), html: null }, "acme.com")).toBeNull();
  });

  test("matches the keyword in the query string too", () => {
    expect(
      extractVerification({ subject: "", text: text("https://acme.com/a?action=Confirm&t=1"), html: null }, "acme.com"),
    ).toEqual({ link: "https://acme.com/a?action=Confirm&t=1" });
  });

  test("reads href links from HTML and decodes &amp;", () => {
    const html = `<p><a href="https://acme.com/verify?a=1&amp;b=2">Verify</a></p><a href="https://other.com/verify">x</a>`;
    expect(extractVerification({ subject: "", text: "", html }, "acme.com")).toEqual({
      link: "https://acme.com/verify?a=1&b=2",
    });
  });

  test("accepts extra link domains and their subdomains, but not lookalikes of them", () => {
    const ats = ["myworkday.com", "workday.com"];
    const ok = (url: string) => extractVerification({ subject: "", text: text(url), html: null }, "acme.com", ats);
    expect(ok("https://wd5.myworkday.com/acme/activate?t=1")).toEqual({ link: "https://wd5.myworkday.com/acme/activate?t=1" });
    expect(ok("https://workday.com/verify")).toEqual({ link: "https://workday.com/verify" });
    for (const url of [
      "https://myworkday.com.evil.io/verify",
      "https://evil-myworkday.com/verify",
      "https://myworkday.co/verify",
      "https://greenhouse.io/verify",
    ]) {
      expect(ok(url)).toBeNull();
    }
  });

  test("strips trailing punctuation from a link in prose", () => {
    expect(
      extractVerification({ subject: "", text: "Open https://acme.com/verify/abc123.", html: null }, "acme.com"),
    ).toEqual({ link: "https://acme.com/verify/abc123" });
  });
});

describe("waitForVerification", () => {
  const since = new Date("2026-12-04T10:00:00Z");

  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      sleeps: [] as number[],
    };
  }

  test("returns as soon as a matching mail appears", async () => {
    const c = clock();
    const calls: Date[] = [];
    let n = 0;
    const source: MailSource = {
      async fetchSince(s) {
        calls.push(s);
        n += 1;
        return n < 3
          ? []
          : [mail({ text: "Your verification code is 135790", date: new Date("2026-12-04T10:00:30Z") })];
      },
    };
    const result = await waitForVerification(source, "careers.acme.com", since, { now: c.now, sleep: c.sleep });
    expect(result).toEqual({ code: "135790" });
    expect(n).toBe(3);
    expect(c.now()).toBe(20_000); // two default 10 s polls
    expect(calls[0]).toEqual(since);
  });

  test("ignores mails dated before since", async () => {
    const c = clock();
    const source: MailSource = {
      async fetchSince() {
        return [mail({ text: "verification code 111111", date: new Date("2026-12-04T09:59:59Z") })];
      },
    };
    const result = await waitForVerification(source, "acme.com", since, {
      now: c.now,
      sleep: c.sleep,
      timeoutMs: 30_000,
    });
    expect(result).toBeNull();
  });

  test("skips mails without a code or link and uses a later one", async () => {
    const c = clock();
    const source: MailSource = {
      async fetchSince() {
        return [
          mail({ subject: "Newsletter", text: "hello", date: new Date("2026-12-04T10:05:00Z") }),
          mail({ text: "OTP 8080", date: new Date("2026-12-04T10:01:00Z") }),
        ];
      },
    };
    expect(await waitForVerification(source, "acme.com", since, { now: c.now, sleep: c.sleep })).toEqual({
      code: "8080",
    });
  });

  test("prefers the newest matching mail", async () => {
    const c = clock();
    const source: MailSource = {
      async fetchSince() {
        return [
          mail({ text: "verification code 111111", date: new Date("2026-12-04T10:01:00Z") }),
          mail({ text: "verification code 222222", date: new Date("2026-12-04T10:09:00Z") }),
        ];
      },
    };
    expect(await waitForVerification(source, "acme.com", since, { now: c.now, sleep: c.sleep })).toEqual({
      code: "222222",
    });
  });

  const sourceOf = (...mails: Mail[]): MailSource => ({ fetchSince: async () => mails });
  const run = (siteHost: string, ...mails: Mail[]) =>
    waitForVerification(sourceOf(...mails), siteHost, since, { now: () => 0, sleep: async () => {}, timeoutMs: 0 });
  const fresh = new Date("2026-12-04T10:05:00Z");

  test("accepts mail from the site's domain, a subdomain, and with a display name", async () => {
    for (const from of ["no-reply@acme.com", "no-reply@mail.acme.com", "Acme Jobs <no-reply@ACME.com>", '"Acme, Inc" <x@acme.com>']) {
      expect(await run("careers.acme.com", mail({ from, text: "Your code is 482913", date: fresh }))).toEqual({ code: "482913" });
    }
  });

  test("rejects a lookalike sender domain", async () => {
    for (const from of [
      "x@acme.com.evil.io",
      "x@evil-acme.com",
      "x@notacme.com",
      "x@acme.co",
      "evil@evil.io",
      "not an address",
      "",
    ]) {
      const result = await run("acme.com", mail({ from, text: "Your code is 482913", date: fresh }));
      expect(result, from).toBeNull();
    }
  });

  test("ignores the display name when judging the sender", async () => {
    for (const from of ['"careers.acme.com" <x@evil.io>', '"x@acme.com" <x@evil.io>', "Acme <acme.com@evil.io>"]) {
      expect(await run("careers.acme.com", mail({ from, text: "Your code is 482913", date: fresh })), from).toBeNull();
    }
  });

  test("skips an untrusted mail and uses an older trusted one", async () => {
    const result = await run(
      "acme.com",
      mail({ from: "x@evil.io", text: "Your code is 111111", date: new Date("2026-12-04T10:09:00Z") }),
      mail({ from: "no-reply@acme.com", text: "Your code is 222222", date: new Date("2026-12-04T10:01:00Z") }),
    );
    expect(result).toEqual({ code: "222222" });
  });

  test.each([
    "no-reply@myworkday.com",
    "Workday <noreply@wd5.myworkday.com>",
    "x@workday.com",
    "x@greenhouse.io",
    "x@us.greenhouse-mail.io",
    "x@lever.co",
    "x@hire.lever.co",
    "x@ashbyhq.com",
    "x@smartrecruiters.com",
    "x@icims.com",
    "x@successfactors.com",
    "x@successfactors.eu",
    "x@sap.com",
    "x@taleo.net",
    "x@oraclecloud.com",
    "x@peoplestrong.com",
  ])("accepts a code from the ATS sender %s", async (from) => {
    expect(await run("careers.acme.com", mail({ from, text: "Your verification code is 482913", date: fresh }))).toEqual({
      code: "482913",
    });
  });

  test.each([
    "x@myworkday.com.evil.io",
    "x@evil-myworkday.com",
    "x@myworkday.co",
    "x@greenhouse.io.evil.io",
    "x@lever.com",
    "x@sap.com.evil.io",
  ])("rejects a code from the ATS lookalike %s", async (from) => {
    expect(await run("careers.acme.com", mail({ from, text: "Your verification code is 482913", date: fresh }))).toBeNull();
  });

  test("accepts an ATS-sent link on the ATS domain group, and on the site's own domain", async () => {
    const onAts = mail({
      from: "noreply@myworkday.com",
      text: "Verify: https://wd5.workday.com/acme/activate?t=1",
      date: fresh,
    });
    expect(await run("careers.acme.com", onAts)).toEqual({ link: "https://wd5.workday.com/acme/activate?t=1" });
    const onSite = mail({ from: "noreply@greenhouse.io", text: "Confirm: https://careers.acme.com/confirm/abc", date: fresh });
    expect(await run("careers.acme.com", onSite)).toEqual({ link: "https://careers.acme.com/confirm/abc" });
  });

  test("rejects an ATS-sent link to an unrelated domain or another ATS's domain", async () => {
    for (const url of [
      "https://evil.io/verify?t=1",
      "https://myworkday.com.evil.io/verify",
      "https://boards.greenhouse.io/verify?t=1",
    ]) {
      const m = mail({ from: "noreply@myworkday.com", text: "Verify: " + url, date: fresh });
      expect(await run("careers.acme.com", m), url).toBeNull();
    }
  });

  test("a site-sent mail may not link to an ATS domain", async () => {
    const m = mail({ from: "no-reply@acme.com", text: "Verify: https://wd5.myworkday.com/verify?t=1", date: fresh });
    expect(await run("careers.acme.com", m)).toBeNull();
  });

  test("a link-only mail with a copyright footer returns the link through the whole flow", async () => {
    const m = mail({
      text: "Verify your email: https://careers.acme.com/verify?t=abc\n\n© 2026 Acme Inc.",
      date: fresh,
    });
    expect(await run("careers.acme.com", m)).toEqual({ link: "https://careers.acme.com/verify?t=abc" });
  });

  test("times out with null after the configured time", async () => {
    const c = clock();
    let polls = 0;
    const source: MailSource = {
      async fetchSince() {
        polls += 1;
        return [];
      },
    };
    const result = await waitForVerification(source, "acme.com", since, {
      now: c.now,
      sleep: c.sleep,
      timeoutMs: 25_000,
      pollMs: 10_000,
    });
    expect(result).toBeNull();
    expect(polls).toBe(4); // t=0, 10, 20, 25
    expect(c.now()).toBe(25_000);
  });

  test("defaults to a 3 minute window polled every 10 seconds", async () => {
    const c = clock();
    let polls = 0;
    const source: MailSource = {
      async fetchSince() {
        polls += 1;
        return [];
      },
    };
    expect(await waitForVerification(source, "acme.com", since, { now: c.now, sleep: c.sleep })).toBeNull();
    expect(c.now()).toBe(180_000);
    expect(polls).toBe(19);
  });

  test("a failing source throws an error that carries no mail content", async () => {
    const source: MailSource = {
      async fetchSince() {
        throw new Error("BODY: your code is 424242");
      },
    };
    const err = await waitForVerification(source, "acme.com", since, { now: () => 0, sleep: async () => {} }).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("424242");
    expect((err as Error).message).not.toContain("BODY");
  });
});

describe("createImapMailSource", () => {
  const secrets: Secrets = {
    anthropicApiKey: "sk-ant-secret",
    gmailAddress: "me@gmail.com",
    gmailAppPassword: "app-pass-secret",
  };

  const raw = (over: { subject?: string; date?: string; body?: string } = {}) =>
    Buffer.from(
      [
        "From: Acme Jobs <no-reply@acme.com>",
        "To: me@gmail.com",
        `Subject: ${over.subject ?? "Verify your email"}`,
        `Date: ${over.date ?? "Fri, 04 Dec 2026 10:05:00 +0000"}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        over.body ?? "Your verification code is 654321.",
        "",
      ].join("\r\n"),
    );

  const rawFrom = (from: string, over: { subject?: string; date?: string; body?: string } = {}) =>
    Buffer.from(raw(over).toString().replace("From: Acme Jobs <no-reply@acme.com>", `From: ${from}`));

  /** Envelope as the IMAP server would report it, taken from the raw message headers. */
  function envelopeOf(buf: Buffer) {
    const text = buf.toString();
    const from = /^From:.*?<?([^<>\s]+@[^<>\s]+?)>?\s*$/m.exec(text)?.[1];
    const date = /^Date: (.+?)\s*$/m.exec(text)?.[1];
    return {
      from: from ? [{ address: from }] : [],
      ...(date ? { date: new Date(date) } : {}),
    };
  }

  function fake(
    opts: {
      uids?: number[] | false;
      searchUids?: (call: number) => number[];
      failAt?: "connect" | "search" | "fetch";
      messages?: Buffer[];
      byUid?: Record<number, Buffer>;
    } = {},
  ) {
    const log: string[] = [];
    let searches = 0;
    const seen: { options?: unknown; lock?: unknown; search?: unknown; searchOpts?: unknown } = {};
    const client: ImapClientLike = {
      on() {
        return client;
      },
      async connect() {
        log.push("connect");
        if (opts.failAt === "connect") throw new Error("Invalid credentials: app-pass-secret");
      },
      async getMailboxLock(path, options) {
        log.push(`lock:${path}`);
        seen.lock = options;
        return { release: () => void log.push("release") };
      },
      async search(query, options) {
        log.push("search");
        seen.search = query;
        seen.searchOpts = options;
        if (opts.failAt === "search") throw new Error("Command failed: your code is 424242");
        searches += 1;
        if (opts.searchUids) return opts.searchUids(searches);
        return opts.uids === undefined ? [11, 12] : opts.uids;
      },
      async fetchOne(uid, query) {
        const kind = "source" in query ? "source" : "envelope";
        log.push(`${kind}:${uid}`);
        if (opts.failAt === "fetch") throw new Error("BODY[] 424242");
        const messages = opts.messages ?? [raw()];
        const buf = opts.byUid?.[Number(uid)] ?? messages[Number(uid) - 11];
        if (!buf) return false;
        const internalDate = new Date("2026-12-04T10:05:01Z");
        return "source" in query ? { source: buf } : { envelope: envelopeOf(buf), internalDate };
      },
      async logout() {
        log.push("logout");
      },
      close() {
        log.push("close");
      },
    };
    const factory = (options: unknown) => {
      seen.options = options;
      return client;
    };
    return { factory, log, seen };
  }

  const since = new Date("2026-12-04T00:00:00Z");

  test("uses Gmail IMAP over TLS with the app password and no logging", async () => {
    const f = fake();
    await createImapMailSource(secrets, f.factory).fetchSince(since);
    expect(f.seen.options).toEqual({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: "me@gmail.com", pass: "app-pass-secret" },
      logger: false,
      // A hung connection must not hold the serialised pipeline for ImapFlow's 5-minute default (M5).
      connectionTimeout: 30_000,
      greetingTimeout: 30_000,
      socketTimeout: 30_000,
    });
  });

  test("opens INBOX read-only, searches by since only, parses mail, then releases and logs out", async () => {
    const f = fake({
      messages: [raw(), raw({ subject: "Second", body: "Hello", date: "Fri, 04 Dec 2026 10:06:00 +0000" })],
    });
    const mails = await createImapMailSource(secrets, f.factory).fetchSince(since);

    expect(f.seen.lock).toEqual({ readOnly: true });
    expect(f.seen.search).toEqual({ since });
    expect(f.seen.searchOpts).toEqual({ uid: true });
    expect(f.log).toEqual([
      "connect",
      "lock:INBOX",
      "search",
      "envelope:11",
      "envelope:12",
      "source:11",
      "source:12",
      "release",
      "logout",
    ]);
    expect(mails).toHaveLength(2);
    expect(mails[0]).toMatchObject({
      from: "no-reply@acme.com",
      subject: "Verify your email",
      html: null,
      date: new Date("2026-12-04T10:05:00Z"),
    });
    expect(mails[0]?.text).toContain("654321");
  });

  test("returns an empty list without fetching when nothing matches", async () => {
    const f = fake({ uids: false });
    expect(await createImapMailSource(secrets, f.factory).fetchSince(since)).toEqual([]);
    expect(f.log).toEqual(["connect", "lock:INBOX", "search", "release", "logout"]);
  });

  test("falls back to the server's internal date when the message has no Date header", async () => {
    const noDate = Buffer.from(
      "From: a@acme.com\r\nSubject: x\r\nContent-Type: text/plain\r\n\r\nverification code 1234\r\n",
    );
    const f = fake({ uids: [11], messages: [noDate] });
    const [m] = await createImapMailSource(secrets, f.factory).fetchSince(since);
    expect(m?.date).toEqual(new Date("2026-12-04T10:05:01Z"));
  });

  test.each(["connect", "search", "fetch"] as const)(
    "a failure at %s still logs out, and the error holds no secret or mail content",
    async (failAt) => {
      const f = fake({ failAt });
      const err = await createImapMailSource(secrets, f.factory)
        .fetchSince(since)
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).not.toContain("app-pass-secret");
      expect(message).not.toContain("424242");
      expect(message).not.toContain("BODY");
      expect(f.log.at(-1)).toMatch(/^(logout|close)$/);
      if (failAt !== "connect") expect(f.log).toContain("release");
    },
  );

  test("reports only the sender's address, not a display name that imitates the site", async () => {
    const spoof = Buffer.from(
      'From: "careers.acme.com" <x@evil.io>\r\nSubject: x\r\nDate: Fri, 04 Dec 2026 10:05:00 +0000\r\nContent-Type: text/plain\r\n\r\nhi\r\n',
    );
    const f = fake({ uids: [11], messages: [spoof] });
    const [m] = await createImapMailSource(secrets, f.factory).fetchSince(since);
    expect(m?.from).toBe("x@evil.io");
  });

  test("reads the envelopes of only the 50 newest messages", async () => {
    const uids = Array.from({ length: 80 }, (_, i) => i + 1);
    const f = fake({ uids });
    await createImapMailSource(secrets, f.factory).fetchSince(since);
    const envelopes = f.log.filter((l) => l.startsWith("envelope:"));
    expect(envelopes).toHaveLength(50);
    expect(envelopes[0]).toBe("envelope:31");
    expect(envelopes.at(-1)).toBe("envelope:80");
  });

  describe("polling cost", () => {
    const acme = rawFrom("Acme Jobs <no-reply@acme.com>");
    const sourceFetches = (log: string[]) => log.filter((l) => l.startsWith("source:"));
    const envelopeFetches = (log: string[]) => log.filter((l) => l.startsWith("envelope:"));
    const trusted = (from: string) => from.endsWith("@acme.com");

    test("never downloads a message whose sender is not trusted", async () => {
      const f = fake({ uids: [11, 12], byUid: { 11: rawFrom("x@evil.io"), 12: rawFrom('"careers.acme.com" <x@evil.io>') } });
      const mails = await createImapMailSource(secrets, f.factory).fetchSince(since, { isTrustedSender: trusted });
      expect(mails).toEqual([]);
      expect(envelopeFetches(f.log)).toEqual(["envelope:11", "envelope:12"]);
      expect(sourceFetches(f.log)).toEqual([]);
    });

    test("downloads a trusted sender's message and passes the bare address to the sender check", async () => {
      const f = fake({ uids: [11, 12], byUid: { 11: rawFrom("x@evil.io"), 12: acme } });
      const asked: string[] = [];
      const mails = await createImapMailSource(secrets, f.factory).fetchSince(since, {
        isTrustedSender: (from) => {
          asked.push(from);
          return trusted(from);
        },
      });
      expect(asked).toEqual(["x@evil.io", "no-reply@acme.com"]);
      expect(sourceFetches(f.log)).toEqual(["source:12"]);
      expect(mails.map((m) => m.from)).toEqual(["no-reply@acme.com"]);
    });

    test("never downloads a message dated before since", async () => {
      const old = rawFrom("no-reply@acme.com", { date: "Thu, 03 Dec 2026 10:05:00 +0000" });
      const f = fake({ uids: [11, 12], byUid: { 11: old, 12: acme } });
      const mails = await createImapMailSource(secrets, f.factory).fetchSince(since, { isTrustedSender: trusted });
      expect(sourceFetches(f.log)).toEqual(["source:12"]);
      expect(mails).toHaveLength(1);
    });

    test("skips UIDs seen in an earlier poll and records the ones it handled", async () => {
      const f = fake({ uids: [11, 12], byUid: { 11: acme, 12: rawFrom("x@evil.io") } });
      const source = createImapMailSource(secrets, f.factory);
      const seen = new Set<number>();
      const query = { isTrustedSender: trusted, seen };

      expect(await source.fetchSince(since, query)).toHaveLength(1);
      expect([...seen].sort()).toEqual([11, 12]);
      const first = f.log.length;

      expect(await source.fetchSince(since, query)).toEqual([]);
      expect(f.log.slice(first).filter((l) => /^(envelope|source):/.test(l))).toEqual([]);
    });

    test("a new UID in a later poll is read, and only that one", async () => {
      const f = fake({
        searchUids: (call) => (call === 1 ? [11, 12] : [11, 12, 13]),
        byUid: { 11: acme, 12: rawFrom("x@evil.io"), 13: acme },
      });
      const source = createImapMailSource(secrets, f.factory);
      const query = { isTrustedSender: trusted, seen: new Set<number>() };
      await source.fetchSince(since, query);
      const first = f.log.length;
      const second = await source.fetchSince(since, query);
      expect(f.log.slice(first).filter((l) => /^(envelope|source):/.test(l))).toEqual(["envelope:13", "source:13"]);
      expect(second).toHaveLength(1);
    });

    test("downloads at most 5 messages per poll, the newest first, and leaves the rest for the next poll", async () => {
      const uids = Array.from({ length: 8 }, (_, i) => i + 11);
      const byUid = Object.fromEntries(
        uids.map((uid) => [uid, rawFrom("no-reply@acme.com", { date: `Fri, 04 Dec 2026 10:${String(uid).padStart(2, "0")}:00 +0000` })]),
      );
      const f = fake({ uids, byUid });
      const source = createImapMailSource(secrets, f.factory);
      const query = { isTrustedSender: trusted, seen: new Set<number>() };

      await source.fetchSince(since, query);
      expect(sourceFetches(f.log)).toEqual(["source:14", "source:15", "source:16", "source:17", "source:18"]);

      const first = f.log.length;
      await source.fetchSince(since, query);
      expect(sourceFetches(f.log.slice(first))).toEqual(["source:11", "source:12", "source:13"]);
      expect(envelopeFetches(f.log.slice(first))).toEqual(["envelope:11", "envelope:12", "envelope:13"]);
    });

    test("waitForVerification keeps one seen set for all polls and trusts the site and ATS senders only", async () => {
      const f = fake({ uids: [11, 12], byUid: { 11: rawFrom("x@evil.io"), 12: rawFrom("no-reply@acme.com", { body: "Hello there" }) } });
      const inner = createImapMailSource(secrets, f.factory);
      const queries: (MailQuery | undefined)[] = [];
      const source: MailSource = {
        fetchSince(s, q) {
          queries.push(q);
          return inner.fetchSince(s, q);
        },
      };
      let t = 0;
      const result = await waitForVerification(source, "careers.acme.com", since, {
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
        timeoutMs: 30_000,
        pollMs: 10_000,
      });

      expect(result).toBeNull();
      expect(queries).toHaveLength(4);
      expect(new Set(queries.map((q) => q?.seen)).size).toBe(1);
      const trust = queries[0]?.isTrustedSender;
      expect(trust?.("no-reply@acme.com")).toBe(true);
      expect(trust?.("x@wd5.myworkday.com")).toBe(true);
      expect(trust?.("x@evil.io")).toBe(false);
      expect(trust?.("x@acme.com.evil.io")).toBe(false);

      // 4 polls, yet each message was read once: one envelope each, one download for the trusted one.
      expect(envelopeFetches(f.log)).toEqual(["envelope:11", "envelope:12"]);
      expect(sourceFetches(f.log)).toEqual(["source:12"]);
    });

    test("a new verification mail arriving in poll 2 is found without re-reading the first poll's mail", async () => {
      const f = fake({
        searchUids: (call) => (call === 1 ? [11] : [11, 12]),
        byUid: {
          11: rawFrom("no-reply@acme.com", { body: "Welcome aboard" }),
          12: rawFrom("no-reply@acme.com", { subject: "Code", body: "Your verification code is 135790." }),
        },
      });
      let t = 0;
      const result = await waitForVerification(createImapMailSource(secrets, f.factory), "acme.com", since, {
        now: () => t,
        sleep: async (ms) => {
          t += ms;
        },
      });
      expect(result).toEqual({ code: "135790" });
      expect(sourceFetches(f.log)).toEqual(["source:11", "source:12"]);
    });
  });

  test("builds a real source without connecting", () => {
    const source = createImapMailSource(secrets);
    expect(typeof source.fetchSince).toBe("function");
  });
});
