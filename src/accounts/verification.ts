import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { Secrets } from "../config/secrets.js";

export type VerificationMail = {
  from: string;
  subject: string;
  text: string;
  html: string | null;
  date: Date;
};

export type MailSource = {
  fetchSince(since: Date, fromDomain: string): Promise<VerificationMail[]>;
};

export type Verification = { code: string } | { link: string };

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 10_000;
// Only the newest messages from a site matter; this also bounds the work per poll.
const MAX_MESSAGES = 20;
const CODE_DISTANCE = 40;

const KEYWORD = /code|otp|verification|verify|one[- ]time/gi;
const DIGITS = /(?<![A-Za-z0-9])\d{4,8}(?![A-Za-z0-9])/g;
const URL_PATTERN = /https:\/\/[^\s"'<>\\]+/gi;
const LINK_PATH = /verify|confirm|activate/i;
const SECOND_LEVEL_LABELS = new Set(["co", "com", "org", "net", "ac", "gov", "edu"]);

/** Error whose message is written by this module only: it never carries mail content or secrets. */
export class MailReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MailReadError";
  }
}

export function registrableDomain(host: string): string {
  const clean = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const labels = clean.split(".");
  if (labels.length <= 2) return clean;
  const secondToLast = labels[labels.length - 2] ?? "";
  const take = SECOND_LEVEL_LABELS.has(secondToLast) ? 3 : 2;
  return labels.slice(-take).join(".");
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/gi, "&");
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]*>/g, " "),
  );
}

function findCode(text: string): string | null {
  const readable = text.replace(URL_PATTERN, " ");
  const keywords = [...readable.matchAll(KEYWORD)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  if (keywords.length === 0) return null;

  let best: { code: string; distance: number } | null = null;
  for (const m of readable.matchAll(DIGITS)) {
    const start = m.index;
    const end = start + m[0].length;
    for (const k of keywords) {
      const distance = k.end <= start ? start - k.end : k.start >= end ? k.start - end : 0;
      if (distance <= CODE_DISTANCE && (best === null || distance < best.distance)) {
        best = { code: m[0], distance };
      }
    }
  }
  return best?.code ?? null;
}

function linksIn(source: string): string[] {
  return [...decodeEntities(source).matchAll(URL_PATTERN)].map((m) => m[0].replace(/[.,;:!?)\]]+$/, ""));
}

function findLink(sources: string[], siteDomain: string): string | null {
  for (const source of sources) {
    for (const candidate of linksIn(source)) {
      let url: URL;
      try {
        url = new URL(candidate);
      } catch {
        continue;
      }
      const host = url.hostname.toLowerCase();
      const onSite = host === siteDomain || host.endsWith(`.${siteDomain}`);
      if (url.protocol === "https:" && onSite && LINK_PATH.test(url.pathname + url.search)) {
        return candidate;
      }
    }
  }
  return null;
}

export function extractVerification(
  mail: { subject: string; text: string; html: string | null },
  siteHost: string,
): Verification | null {
  const htmlText = mail.html ? htmlToText(mail.html) : "";

  for (const text of [mail.subject, mail.text, htmlText]) {
    const code = findCode(text);
    if (code) return { code };
  }

  const link = findLink([mail.text, mail.html ?? ""], registrableDomain(siteHost));
  return link ? { link } : null;
}

export type WaitOptions = {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export async function waitForVerification(
  source: MailSource,
  siteHost: string,
  since: Date,
  opts: WaitOptions = {},
): Promise<Verification | null> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const domain = registrableDomain(siteHost);
  const deadline = now() + timeoutMs;

  for (;;) {
    let mails: VerificationMail[];
    try {
      mails = await source.fetchSince(since, domain);
    } catch (e) {
      // Only our own messages are safe to pass on; anything else might quote mail content.
      if (e instanceof MailReadError) throw e;
      throw new MailReadError("Could not read the inbox while waiting for a verification mail");
    }

    const fresh = mails
      .filter((m) => m.date.getTime() >= since.getTime())
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    for (const m of fresh) {
      const found = extractVerification(m, siteHost);
      if (found) return found;
    }

    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(pollMs, remaining));
  }
}

/** The part of ImapFlow this module uses, so tests can inject a fake. */
export type ImapClientLike = {
  on(event: "error", listener: (err: unknown) => void): unknown;
  connect(): Promise<unknown>;
  getMailboxLock(path: string, options: { readOnly: boolean }): Promise<{ release(): void }>;
  search(query: { since: Date; from: string }, options: { uid: true }): Promise<number[] | false | undefined>;
  fetchOne(
    uid: string,
    query: { source: true; internalDate: true },
    options: { uid: true },
  ): Promise<{ source?: Buffer | undefined; internalDate?: Date | string | undefined } | false>;
  logout(): Promise<unknown>;
  close(): void;
};

export type ImapClientOptions = {
  host: string;
  port: number;
  secure: true;
  auth: { user: string; pass: string };
  logger: false;
};

export type ImapClientFactory = (options: ImapClientOptions) => ImapClientLike;

const defaultFactory: ImapClientFactory = (options) => new ImapFlow(options);

function errorCode(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(code) ? ` (${code})` : "";
}

export function createImapMailSource(secrets: Secrets, createClient: ImapClientFactory = defaultFactory): MailSource {
  return {
    async fetchSince(since, fromDomain) {
      const client = createClient({
        host: "imap.gmail.com",
        port: 993,
        secure: true,
        auth: { user: secrets.gmailAddress, pass: secrets.gmailAppPassword },
        logger: false,
      });
      // ImapFlow emits socket errors as events; without a listener Node would crash the process.
      client.on("error", () => {});

      try {
        await client.connect();
        const lock = await client.getMailboxLock("INBOX", { readOnly: true });
        try {
          const uids = await client.search({ since, from: fromDomain }, { uid: true });
          if (!uids || uids.length === 0) return [];

          const mails: VerificationMail[] = [];
          for (const uid of uids.slice(-MAX_MESSAGES)) {
            const message = await client.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
            if (!message || !message.source) continue;
            const parsed = await simpleParser(message.source);
            const internal = message.internalDate ? new Date(message.internalDate) : null;
            mails.push({
              from: parsed.from?.text ?? "",
              subject: parsed.subject ?? "",
              text: parsed.text ?? "",
              html: typeof parsed.html === "string" ? parsed.html : null,
              date: parsed.date ?? internal ?? new Date(0),
            });
          }
          return mails;
        } finally {
          lock.release();
        }
      } catch (e) {
        // Server replies can quote credentials or message data, so report only a fixed message plus a short code.
        throw new MailReadError(`Could not read the Gmail inbox over IMAP${errorCode(e)}`);
      } finally {
        try {
          await client.logout();
        } catch {
          // Logout fails when the connection never opened or already dropped; closing the socket is the cleanup.
          client.close();
        }
      }
    },
  };
}
