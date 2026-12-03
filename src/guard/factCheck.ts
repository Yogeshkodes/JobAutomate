import type { EmailDraft, Triage } from "../ai/types.js";
import type { Profile } from "../profile/schema.js";

const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
// Matches links with or without a scheme ("https://x.io/a", "www.x.io", "github.com/asha").
// Any explicit http(s) link is checked whatever its host; scheme-less ones need a dotted host.
const URL_RE =
  /https?:\/\/[^\s<>"']+|(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#][^\s<>"']*)?/gi;

/** Stable start of the question parked when a draft fails the fact check. */
export const FACT_CHECK_QUESTION_PREFIX = "Please confirm these claims from the draft email:";
/** Stored answer text for a claim the user confirmed; its values then count as profile facts. */
export const CONFIRMED_ANSWER_PREFIX = "Confirmed: ";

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

/** Line prefix appended to a screenshot job's source text once the user has confirmed its addresses. */
export const USER_CONFIRMED_MARKER = "[confirmed by user] ";

/** Addresses the user confirmed by hand (only text after the marker counts, not the free-text note). */
export function confirmedRecipients(sourceText: string): Set<string> {
  const confirmedLines = sourceText
    .toLowerCase()
    .split("\n")
    .filter((line) => line.startsWith(USER_CONFIRMED_MARKER));
  return new Set(confirmedLines.join(" ").match(EMAIL_RE) ?? []);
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
      // Only values are facts. Keys are field names or the user's saved questions.
      for (const inner of Object.values(value)) walk(inner);
    }
  };
  const { resumes: _resumes, answers, ...facts } = profile;
  walk(facts);
  for (const [question, answer] of Object.entries(answers)) {
    // An answer to a fact-check question only counts as a fact when the user confirmed the claim.
    // "No, 3 years, not 7" mentions 7 but rejects it, so its digits must not make 7 look supported.
    const rejectedClaim =
      question.startsWith(FACT_CHECK_QUESTION_PREFIX.toLowerCase()) && !answer.startsWith(CONFIRMED_ANSWER_PREFIX);
    if (!rejectedClaim) walk(answer);
  }
  return values.join(" | ");
}

const MAX_QUESTION_CHARS = 1000;
const MAX_SENTENCE_CHARS = 120;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function mentions(sentence: string, item: string): boolean {
  if (/^\d+(?:\.\d+)*$/.test(item)) {
    return (sentence.match(NUMBER_RE) ?? []).some((token) => normaliseNumber(token) === item);
  }
  return normalise(sentence).includes(normalise(item));
}

/**
 * The question shown when a draft fails the fact check: for each unsupported item, the draft
 * sentence that contains it, so the user can tell what they are confirming. Plain text, <= 1000 chars.
 */
export function describeUnsupported(draft: EmailDraft, unsupported: string[]): string {
  const sentences = sentencesOf(`${draft.subject}\n${draft.body}`);
  const lines = unsupported.map((item) => {
    const found = sentences.find((s) => mentions(s, item));
    return { item, sentence: found === undefined || found === item ? null : clip(found, MAX_SENTENCE_CHARS) };
  });
  const render = (l: (typeof lines)[number]): string =>
    l.sentence === null ? `- "${l.item}"` : `- "${l.sentence}" (${l.item})`;
  const build = (): string => [FACT_CHECK_QUESTION_PREFIX, ...lines.map(render)].join("\n");

  // Over the cap: drop the sentence context from the last lines first, then cut as a last resort.
  for (let i = lines.length - 1; i >= 0 && build().length > MAX_QUESTION_CHARS; i--) {
    const line = lines[i];
    if (line) line.sentence = null;
  }
  return clip(build(), MAX_QUESTION_CHARS);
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

function maskNames(text: string, names: string[]): string {
  let masked = text;
  for (const name of names) {
    const trimmed = name.trim();
    if (!/\d/.test(trimmed)) continue;
    const pattern = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    masked = masked.replace(new RegExp(pattern, "gi"), " ");
  }
  return masked;
}

/**
 * The number, email and link part of the fact check, for any text written about the candidate
 * (an email, a form answer). Numbers must come from the profile alone: a post that asks for
 * "5+ years of React" states a requirement, not evidence the candidate has it. Emails and links
 * may also come from the post, e.g. replying to the address it published.
 */
export function checkClaims(text: string, profile: Profile, job: Triage): FactCheckResult {
  const profileText = normalise(profileFacts(profile));
  const profileNumbers = new Set((profileText.match(NUMBER_RE) ?? []).map(normaliseNumber));
  const contactCorpus = normalise(`${profileFacts(profile)} ${job.postText}`);
  const corpusEmails = new Set(contactCorpus.match(EMAIL_RE) ?? []);
  const corpusUrls = new Set(extractUrls(contactCorpus).map((u) => u.key));
  const unsupported = new Set<string>();

  // The text must name the role and company ("SDE 2", "Web3 Labs"), so their digits are not
  // claims. They are blanked out where they appear, rather than whitelisted, so "SDE 2" in the
  // role cannot make an unrelated "2 years of Kubernetes" look supported.
  const claimsText = maskNames(text, [job.role, job.company]);
  for (const token of claimsText.match(NUMBER_RE) ?? []) {
    if (!profileNumbers.has(normaliseNumber(token))) unsupported.add(normaliseNumber(token));
  }

  // Whole-address / whole-link matching: "hr@acme.com" must not pass because the
  // corpus contains "xhr@acme.com", nor "github.com/asha" because of "github.com/asharao".
  const lower = text.toLowerCase();
  for (const email of lower.match(EMAIL_RE) ?? []) {
    if (!corpusEmails.has(email)) unsupported.add(email);
  }
  for (const url of extractUrls(lower)) {
    if (!corpusUrls.has(url.key)) unsupported.add(url.asWritten);
  }

  return { ok: unsupported.size === 0, unsupported: [...unsupported] };
}

export function factCheck(draft: EmailDraft, profile: Profile, job: Triage): FactCheckResult {
  const profileText = normalise(profileFacts(profile));
  const unsupported = new Set<string>();

  for (const fact of draft.factsUsed) {
    if (!profileText.includes(normalise(fact))) unsupported.add(fact);
  }
  const claims = checkClaims(`${draft.subject}\n${draft.body}`, profile, job);
  for (const item of claims.unsupported) unsupported.add(item);

  return { ok: unsupported.size === 0, unsupported: [...unsupported] };
}
