import { describe, expect, test } from "vitest";
import {
  createImapMailSource,
  extractVerification,
  registrableDomain,
  waitForVerification,
  type ImapClientLike,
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

  test("returns as soon as a matching mail appears and passes the registrable domain", async () => {
    const c = clock();
    const calls: { since: Date; domain: string }[] = [];
    let n = 0;
    const source: MailSource = {
      async fetchSince(s, domain) {
        calls.push({ since: s, domain });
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
    expect(calls[0]).toEqual({ since, domain: "acme.com" });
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

  function fake(opts: { uids?: number[] | false; failAt?: "connect" | "search" | "fetch"; messages?: Buffer[] } = {}) {
    const log: string[] = [];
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
        return opts.uids === undefined ? [11, 12] : opts.uids;
      },
      async fetchOne(uid) {
        log.push(`fetch:${uid}`);
        if (opts.failAt === "fetch") throw new Error("BODY[] 424242");
        const messages = opts.messages ?? [raw()];
        const buf = messages[Number(uid) - 11];
        return buf ? { source: buf, internalDate: new Date("2026-12-04T10:05:01Z") } : false;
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
    await createImapMailSource(secrets, f.factory).fetchSince(since, "acme.com");
    expect(f.seen.options).toEqual({
      host: "imap.gmail.com",
      port: 993,
      secure: true,
      auth: { user: "me@gmail.com", pass: "app-pass-secret" },
      logger: false,
    });
  });

  test("opens INBOX read-only, searches by since and from, parses mail, then releases and logs out", async () => {
    const f = fake({
      messages: [raw(), raw({ subject: "Second", body: "Hello", date: "Fri, 04 Dec 2026 10:06:00 +0000" })],
    });
    const mails = await createImapMailSource(secrets, f.factory).fetchSince(since, "acme.com");

    expect(f.seen.lock).toEqual({ readOnly: true });
    expect(f.seen.search).toEqual({ since, from: "acme.com" });
    expect(f.seen.searchOpts).toEqual({ uid: true });
    expect(f.log).toEqual(["connect", "lock:INBOX", "search", "fetch:11", "fetch:12", "release", "logout"]);
    expect(mails).toHaveLength(2);
    expect(mails[0]).toMatchObject({
      from: expect.stringContaining("no-reply@acme.com"),
      subject: "Verify your email",
      html: null,
      date: new Date("2026-12-04T10:05:00Z"),
    });
    expect(mails[0]?.text).toContain("654321");
  });

  test("returns an empty list without fetching when nothing matches", async () => {
    const f = fake({ uids: false });
    expect(await createImapMailSource(secrets, f.factory).fetchSince(since, "acme.com")).toEqual([]);
    expect(f.log).toEqual(["connect", "lock:INBOX", "search", "release", "logout"]);
  });

  test("falls back to the server's internal date when the message has no Date header", async () => {
    const noDate = Buffer.from(
      "From: a@acme.com\r\nSubject: x\r\nContent-Type: text/plain\r\n\r\nverification code 1234\r\n",
    );
    const f = fake({ uids: [11], messages: [noDate] });
    const [m] = await createImapMailSource(secrets, f.factory).fetchSince(since, "acme.com");
    expect(m?.date).toEqual(new Date("2026-12-04T10:05:01Z"));
  });

  test.each(["connect", "search", "fetch"] as const)(
    "a failure at %s still logs out, and the error holds no secret or mail content",
    async (failAt) => {
      const f = fake({ failAt });
      const err = await createImapMailSource(secrets, f.factory)
        .fetchSince(since, "acme.com")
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

  test("builds a real source without connecting", () => {
    const source = createImapMailSource(secrets);
    expect(typeof source.fetchSince).toBe("function");
  });
});
