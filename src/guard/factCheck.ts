import type { EmailDraft, Triage } from "../ai/types.js";
import type { Profile } from "../profile/schema.js";

const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
// Matches links with or without a scheme ("https://x.io/a", "www.x.io", "github.com/asha").
// Any explicit http(s) link is checked whatever its host; scheme-less ones need a dotted host.
const URL_RE =
  /https?:\/\/[^\s<>"']+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#][^\s<>"']*)?/gi;

function normalise(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

// "12,00,000" and "1200000" must compare equal; decimals stay as written.
function normaliseNumber(token: string): string {
  return token.replace(/,/g, "");
}

function stripTrailingPunctuation(value: string): string {
  return value.replace(/[.,;:!?)\]]+$/, "");
}

const VALID_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/;

// Only addresses the post itself publishes may receive an email. Extracting whole
// addresses from the text (rather than substring matching) stops "hr@acme.com"
// from being accepted because the post says "xhr@acme.com" or "hr@acme.com.au".
export function validRecipients(job: Triage, sourceText: string): string[] {
  const published = new Set(
    `${sourceText} ${job.postText}`.toLowerCase().match(EMAIL_RE) ?? [],
  );
  const result = new Set<string>();
  for (const candidate of job.contactEmails) {
    const email = candidate.trim().toLowerCase();
    if (VALID_EMAIL_RE.test(email) && published.has(email)) result.add(email);
  }
  return [...result];
}

export interface FactCheckResult {
  ok: boolean;
  unsupported: string[];
}

// Resume ids and file names are bookkeeping, not facts about the candidate: their digits
// (uuids, "cv-2024.pdf") must not make an invented number look supported.
function profileFacts(profile: Profile): string {
  const values: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string" || typeof value === "number") values.push(String(value));
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      // Only values are facts. Keys are field names or the user's saved questions, e.g. the
      // answer key "please confirm: 7" must not make "7" look confirmed when the answer was "no".
      for (const inner of Object.values(value)) walk(inner);
    }
  };
  const { resumes: _resumes, ...facts } = profile;
  walk(facts);
  return values.join(" | ");
}

function canonicalUrl(raw: string): string {
  return stripTrailingPunctuation(raw.toLowerCase())
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/+$/, "");
}

function extractUrls(text: string): { asWritten: string; key: string }[] {
  const withoutEmails = text.replace(EMAIL_RE, " ");
  return (withoutEmails.match(URL_RE) ?? []).map((raw) => ({
    asWritten: stripTrailingPunctuation(raw),
    key: canonicalUrl(raw),
  }));
}

export function factCheck(draft: EmailDraft, profile: Profile, job: Triage): FactCheckResult {
  // Claims about the candidate (numbers, factsUsed) must come from the profile alone: a post
  // that asks for "5+ years of React" states a requirement, not evidence the candidate has it.
  // Emails and links may also come from the post, e.g. replying to the address it published.
  const profileText = normalise(profileFacts(profile));
  const profileNumbers = new Set((profileText.match(NUMBER_RE) ?? []).map(normaliseNumber));
  const contactCorpus = normalise(`${profileFacts(profile)} ${job.postText}`);
  const corpusEmails = new Set(contactCorpus.match(EMAIL_RE) ?? []);
  const corpusUrls = new Set(extractUrls(contactCorpus).map((u) => u.key));
  const unsupported = new Set<string>();

  for (const fact of draft.factsUsed) {
    if (!profileText.includes(normalise(fact))) unsupported.add(fact);
  }

  for (const token of `${draft.subject} ${draft.body}`.match(NUMBER_RE) ?? []) {
    if (!profileNumbers.has(normaliseNumber(token))) unsupported.add(normaliseNumber(token));
  }

  // Whole-address / whole-link matching: "hr@acme.com" must not pass because the
  // corpus contains "xhr@acme.com", nor "github.com/asha" because of "github.com/asharao".
  const body = draft.body.toLowerCase();
  for (const email of body.match(EMAIL_RE) ?? []) {
    if (!corpusEmails.has(email)) unsupported.add(email);
  }
  for (const url of extractUrls(body)) {
    if (!corpusUrls.has(url.key)) unsupported.add(url.asWritten);
  }

  return { ok: unsupported.size === 0, unsupported: [...unsupported] };
}
