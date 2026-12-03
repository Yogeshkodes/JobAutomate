import type { EmailDraft, Triage } from "../ai/types.js";
import type { Profile } from "../profile/schema.js";

const NUMBER_RE = /\d+(?:[.,]\d+)*/g;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s<>"']+/gi;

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

export interface FactCheckResult {
  ok: boolean;
  unsupported: string[];
}

export function factCheck(draft: EmailDraft, profile: Profile, job: Triage): FactCheckResult {
  const corpus = normalise(`${JSON.stringify(profile)} ${job.postText}`);
  const corpusNumbers = new Set((corpus.match(NUMBER_RE) ?? []).map(normaliseNumber));
  const unsupported = new Set<string>();

  for (const fact of draft.factsUsed) {
    if (!corpus.includes(normalise(fact))) unsupported.add(fact);
  }

  for (const token of `${draft.subject} ${draft.body}`.match(NUMBER_RE) ?? []) {
    if (!corpusNumbers.has(normaliseNumber(token))) unsupported.add(normaliseNumber(token));
  }

  const body = draft.body.toLowerCase();
  for (const email of body.match(EMAIL_RE) ?? []) {
    if (!corpus.includes(email)) unsupported.add(email);
  }
  for (const rawUrl of body.match(URL_RE) ?? []) {
    const url = stripTrailingPunctuation(rawUrl);
    if (!corpus.includes(url)) unsupported.add(url);
  }

  return { ok: unsupported.size === 0, unsupported: [...unsupported] };
}
