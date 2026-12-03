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

export type MailQuery = {
  /**
   * Judges the bare sender address from the envelope. Only mail that passes is downloaded in full;
   * left out, every sender passes.
   */
  isTrustedSender?: (from: string) => boolean;
  /**
   * UIDs already dealt with in earlier polls of one wait. The source skips them and adds the ones
   * it handles, so a mail is never read twice. Left out, nothing is skipped.
   */
  seen?: Set<number>;
};

export type MailSource = {
  /**
   * New INBOX mail received since `since`, downloaded in full only when its envelope sender is
   * trusted and its date is not before `since` (newest 50 envelopes and 5 full mails per call).
   * The caller still checks the parsed sender.
   */
  fetchSince(since: Date, query?: MailQuery): Promise<VerificationMail[]>;
};

export type Verification = { code: string } | { link: string };

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 10_000;
// The search is not limited by sender, so these bound the work per poll: small envelope
// fetches for the newest messages, full downloads only for trusted senders.
const MAX_ENVELOPES = 50;
const MAX_DOWNLOADS = 5;
const CODE_DISTANCE = 40;

// Applicant tracking systems send verification mail from their own domains, not the employer's.
// Each group is one product; a mail from a group may link to any domain of that same group.
const ATS_DOMAIN_GROUPS: readonly (readonly string[])[] = [
  ["myworkday.com", "workday.com"],
  ["greenhouse.io", "greenhouse-mail.io"],
  ["lever.co", "hire.lever.co"],
  ["ashbyhq.com"],
  ["smartrecruiters.com"],
  ["icims.com"],
  ["successfactors.com", "successfactors.eu", "sap.com"],
  ["taleo.net", "oraclecloud.com"],
  ["peoplestrong.com"],
];

const KEYWORD = /\b(?:otp|pin)\b|code|verification|verify|one[- ]time|passcode/gi;
const MONTH =
  String.raw`\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?`;
// Numbers right after a postal-code label: "postal code 94105", "ZIP: 94105", "PIN code 411001".
const POSTAL_LABEL = /(?:\b(?:postal|post|zip|pin)[\s-]*code|\b(?:postal|zip)\b)(?:\s+is)?[\s:#.-]*$/i;
// Years in a copyright line or a date are not codes.
const YEAR_BEFORE = new RegExp(
  String.raw`(?:©|\(c\)|copyright|${MONTH}\s*(?:\d{1,2}(?:st|nd|rd|th)?\s*,?\s*)?|\d{1,2}[-/.]\s*)[\s:]*$`,
  "i",
);
const YEAR_AFTER = new RegExp(
  String.raw`^(?:[-/.]\d{1,2}\b|\s*[-–]\s*(?:19|20)\d{2}\b|\s+${MONTH}|[^\n]{0,60}?\ball rights reserved)`,
  "i",
);
const DIGITS = /(?<![A-Za-z0-9])\d{4,8}(?![A-Za-z0-9])/g;
const URL_PATTERN = /https:\/\/[^\s"'<>\\]+/gi;
const LINK_PATH = /verify|confirm|activate/i;
// Opening one of these has a real side effect (or is not about the account at all), even when the
// address also says "confirm" (M6).
const NEVER_LINK = /unsubscribe|opt-?out|preferences|privacy/i;
// ImapFlow waits up to 5 minutes on a silent socket; the pipeline queue must not (M5).
const IMAP_TIMEOUT_MS = 30_000;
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
    .replace(/&copy;/gi, "©")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, "&");
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/?(?:p|div|br|tr|li|ul|ol|h[1-6]|table)\b[^>]*>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  );
}

type Keyword = { start: number; end: number; text: string };

/** "postal code", "zip code", "PIN code" name an address field, not a verification code. */
function isAddressKeyword(text: string, k: Keyword): boolean {
  const word = k.text.toLowerCase();
  if (word === "code") return /(?:postal|post|zip|pin)[\s-]*$/i.test(text.slice(Math.max(0, k.start - 8), k.start));
  if (word === "pin") return /^[\s-]*code/i.test(text.slice(k.end, k.end + 8));
  return false;
}

function isPostalOrYear(text: string, digits: string, start: number, end: number): boolean {
  if (POSTAL_LABEL.test(text.slice(Math.max(0, start - 30), start))) return true;
  if (!/^(?:19|20)\d{2}$/.test(digits)) return false;
  return YEAR_BEFORE.test(text.slice(Math.max(0, start - 40), start)) || YEAR_AFTER.test(text.slice(end, end + 80));
}

function findCode(text: string): string | null {
  const readable = text.replace(URL_PATTERN, " ");
  const keywords: Keyword[] = [...readable.matchAll(KEYWORD)]
    .map((m) => ({ start: m.index, end: m.index + m[0].length, text: m[0] }))
    .filter((k) => !isAddressKeyword(readable, k));
  if (keywords.length === 0) return null;

  let best: { code: string; distance: number } | null = null;
  for (const m of readable.matchAll(DIGITS)) {
    const start = m.index;
    const end = start + m[0].length;
    if (isPostalOrYear(readable, m[0], start, end)) continue;
    for (const k of keywords) {
      let distance: number;
      if (k.end <= start) {
        distance = start - k.end; // keyword first: the code may sit on the next line
      } else if (k.start >= end && !readable.slice(end, k.start).includes("\n")) {
        distance = k.start - end; // keyword after the digits: same line only
      } else {
        continue;
      }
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

function isOnDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function findLink(sources: string[], domains: string[]): string | null {
  for (const source of sources) {
    for (const candidate of linksIn(source)) {
      let url: URL;
      try {
        url = new URL(candidate);
      } catch {
        continue;
      }
      const host = url.hostname.toLowerCase();
      const onAllowedDomain = domains.some((d) => isOnDomain(host, d));
      if (NEVER_LINK.test(candidate)) continue;
      if (url.protocol === "https:" && onAllowedDomain && LINK_PATH.test(url.pathname + url.search)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Domain of the address in a From value. Works on the address itself, so a display name such as
 * "careers.acme.com" <x@evil.io> cannot pass for the site.
 */
function senderDomain(from: string): string | null {
  const angle = /<([^<>]+)>\s*$/.exec(from);
  const address = (angle?.[1] ?? from).trim();
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  const domain = address
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain) ? domain : null;
}

/**
 * Extra link domains a mail from `from` may use besides the site's own: `[]` for the site itself,
 * the sender's ATS domain group for an ATS, and `null` when the sender is not trusted at all.
 */
function trustedExtraLinkDomains(from: string, siteDomain: string): string[] | null {
  const domain = senderDomain(from);
  if (!domain) return null;
  if (isOnDomain(domain, siteDomain)) return [];
  const group = ATS_DOMAIN_GROUPS.find((g) => g.some((d) => isOnDomain(domain, d)));
  return group ? [...group] : null;
}

/** Mail content only: sender trust is checked by `waitForVerification`, which passes the sender's ATS domains. */
export function extractVerification(
  mail: { subject: string; text: string; html: string | null },
  siteHost: string,
  extraLinkDomains: readonly string[] = [],
): Verification | null {
  const htmlText = mail.html ? htmlToText(mail.html) : "";

  for (const text of [mail.subject, mail.text, htmlText]) {
    const code = findCode(text);
    if (code) return { code };
  }

  const link = findLink([mail.text, mail.html ?? ""], [registrableDomain(siteHost), ...extraLinkDomains]);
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
  const query: MailQuery = {
    isTrustedSender: (from) => trustedExtraLinkDomains(from, domain) !== null,
    seen: new Set<number>(),
  };

  for (;;) {
    let mails: VerificationMail[];
    try {
      mails = await source.fetchSince(since, query);
    } catch (e) {
      // Only our own messages are safe to pass on; anything else might quote mail content.
      if (e instanceof MailReadError) throw e;
      throw new MailReadError("Could not read the inbox while waiting for a verification mail");
    }

    const fresh = mails
      .filter((m) => m.date.getTime() >= since.getTime())
      .sort((a, b) => b.date.getTime() - a.date.getTime());
    for (const m of fresh) {
      const extraLinkDomains = trustedExtraLinkDomains(m.from, domain);
      if (extraLinkDomains === null) continue;
      const found = extractVerification(m, siteHost, extraLinkDomains);
      if (found) return found;
    }

    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(pollMs, remaining));
  }
}

export type ImapMessageLike = {
  source?: Buffer | undefined;
  internalDate?: Date | string | undefined;
  envelope?:
    | {
        date?: Date | string | undefined;
        from?: { address?: string | undefined }[] | undefined;
      }
    | undefined;
};

/** The part of ImapFlow this module uses, so tests can inject a fake. */
export type ImapClientLike = {
  on(event: "error", listener: (err: unknown) => void): unknown;
  connect(): Promise<unknown>;
  getMailboxLock(path: string, options: { readOnly: boolean }): Promise<{ release(): void }>;
  search(query: { since: Date }, options: { uid: true }): Promise<number[] | false | undefined>;
  fetchOne(
    uid: string,
    query: { envelope: true; internalDate: true } | { source: true },
    options: { uid: true },
  ): Promise<ImapMessageLike | false>;
  logout(): Promise<unknown>;
  close(): void;
};

export type ImapClientOptions = {
  host: string;
  port: number;
  secure: true;
  auth: { user: string; pass: string };
  logger: false;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
};

export type ImapClientFactory = (options: ImapClientOptions) => ImapClientLike;

const defaultFactory: ImapClientFactory = (options) => new ImapFlow(options);

function errorCode(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(code) ? ` (${code})` : "";
}

function toDate(value: Date | string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function createImapMailSource(secrets: Secrets, createClient: ImapClientFactory = defaultFactory): MailSource {
  return {
    async fetchSince(since, query = {}) {
      const isTrustedSender = query.isTrustedSender ?? (() => true);
      const seen = query.seen ?? new Set<number>();
      const client = createClient({
        host: "imap.gmail.com",
        port: 993,
        secure: true,
        auth: { user: secrets.gmailAddress, pass: secrets.gmailAppPassword },
        logger: false,
        connectionTimeout: IMAP_TIMEOUT_MS,
        greetingTimeout: IMAP_TIMEOUT_MS,
        socketTimeout: IMAP_TIMEOUT_MS,
      });
      // ImapFlow emits socket errors as events; without a listener Node would crash the process.
      client.on("error", () => {});

      try {
        await client.connect();
        const lock = await client.getMailboxLock("INBOX", { readOnly: true });
        try {
          const uids = await client.search({ since }, { uid: true });
          if (!uids || uids.length === 0) return [];

          // Envelopes are small. A mail is checked once: whatever its envelope rules out is marked seen
          // and never read again, because mail does not change.
          const newest = [...uids]
            .sort((x, y) => x - y)
            .slice(-MAX_ENVELOPES)
            .filter((uid) => !seen.has(uid));
          const candidates: { uid: number; date: Date; internal: Date | null }[] = [];
          for (const uid of newest) {
            const fetched = await client.fetchOne(String(uid), { envelope: true, internalDate: true }, { uid: true });
            const head = fetched || null;
            const internal = head ? toDate(head.internalDate) : null;
            const date = head ? (toDate(head.envelope?.date) ?? internal ?? new Date(0)) : null;
            const from = head?.envelope?.from?.[0]?.address ?? "";
            if (!date || date.getTime() < since.getTime() || !isTrustedSender(from)) {
              seen.add(uid);
              continue;
            }
            candidates.push({ uid, date, internal });
          }

          // Qualifying mail beyond the download limit stays unseen and is looked at in a later poll.
          const chosen = candidates
            .sort((a, b) => b.date.getTime() - a.date.getTime() || b.uid - a.uid)
            .slice(0, MAX_DOWNLOADS)
            .sort((a, b) => a.uid - b.uid);
          const mails: VerificationMail[] = [];
          for (const { uid, internal } of chosen) {
            const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
            seen.add(uid);
            if (!message || !message.source) continue;
            const parsed = await simpleParser(message.source);
            mails.push({
              from: parsed.from?.value[0]?.address ?? "",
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
