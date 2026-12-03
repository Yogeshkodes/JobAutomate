import type { Ai, Triage } from "../ai/types.js";
import { checkClaims, describeUnsupported } from "../guard/factCheck.js";
import type { Profile } from "../profile/schema.js";
import { normaliseLabel } from "../profile/store.js";
import type { FieldDescriptor } from "./fields.js";

/**
 * What to put into a form. `fills` holds one entry per field to fill; a checkbox to tick has the
 * value "true", a radio or select holds the exact option text. `question` is set when the tool
 * cannot finish by itself: it is the field label, "Do you agree to: <label>?", or (whenever
 * `unsupported` is not empty) the fact-check confirmation question. Nothing should be filled
 * while `question` is set.
 */
export type FieldPlan = {
  fills: { id: string; value: string }[];
  resumeFieldIds: string[];
  question: string | null;
  unsupported: string[];
};

// Same rule as the pipeline's reply check: whole first word only, so "yesterday" is not a yes.
const AFFIRMATIVE_RE = /^\s*(?:yes|y|haan|ha|confirm|confirmed|correct|true)\b/i;
const RESUME_LABEL_RE = /resume|cv/i;
// A checkbox that asks the candidate to consent to something. The tool never ticks one on its own.
const AGREE_LABEL_RE = /\b(?:agree|accept|consent|acknowledge|certify|declare|terms|privacy|policy|i have read)\b/i;

export function agreeQuestion(label: string): string {
  return `Do you agree to: ${label}?`;
}

function nameParts(fullName: string): { full: string; first: string; last: string } {
  const tokens = fullName.trim().split(/\s+/).filter((t) => t !== "");
  return {
    full: tokens.join(" "),
    first: tokens[0] ?? "",
    last: tokens.length > 1 ? (tokens[tokens.length - 1] ?? "") : "",
  };
}

type Rule = { applies(field: FieldDescriptor): boolean; value(profile: Profile): string | undefined };

const isTextLike = (f: FieldDescriptor): boolean => f.kind === "text" || f.kind === "url";
const labelIs =
  (re: RegExp) =>
  (f: FieldDescriptor): boolean =>
    re.test(f.label.trim());

// Deterministic fills, tried in order. A rule whose profile value is empty does not fill anything,
// so the field moves on to saved answers and the AI.
const RULES: Rule[] = [
  {
    applies: (f) => f.kind === "text" && labelIs(/^(?:(?:legal|your|preferred) )?first[ -]?name$|^given name$|^forename$/i)(f),
    value: (p) => nameParts(p.fullName).first,
  },
  {
    applies: (f) => f.kind === "text" && labelIs(/^(?:(?:legal|your) )?(?:last|family)[ -]?name$|^surname$/i)(f),
    value: (p) => nameParts(p.fullName).last,
  },
  {
    applies: (f) => f.kind === "text" && labelIs(/^(?:(?:your|legal|candidate|applicant) )?(?:full )?name$/i)(f),
    value: (p) => nameParts(p.fullName).full,
  },
  {
    applies: (f) => f.kind === "email" || (f.kind === "text" && /e-?mail/i.test(f.label)),
    value: (p) => p.email,
  },
  {
    applies: (f) => f.kind === "tel" || (f.kind === "text" && /phone|mobile|contact number/i.test(f.label)),
    value: (p) => p.phone,
  },
  {
    applies: (f) =>
      f.kind === "text" && labelIs(/^(?:(?:current|present|your|home) )?(?:location|city|town)(?:\s*\(.*\))?$/i)(f),
    value: (p) => p.location,
  },
  { applies: (f) => isTextLike(f) && /linkedin/i.test(f.label), value: (p) => p.links.linkedin },
  { applies: (f) => isTextLike(f) && /github/i.test(f.label), value: (p) => p.links.github },
  {
    applies: (f) =>
      isTextLike(f) &&
      labelIs(/portfolio|personal (?:web ?)?site|^(?:(?:your|personal) )?(?:website|web site|site)(?: url)?$/i)(f),
    value: (p) => p.links.portfolio,
  },
];

function squash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Turns a candidate value into what the filler should type or pick, or null when it is not
 * usable. A select or radio takes only a listed option (matched ignoring case, returned exactly as
 * listed). A checkbox gives "true" for a yes and "" for anything else ("answered, leave unticked").
 */
function usableValue(field: FieldDescriptor, raw: string): string | null {
  const value = raw.trim();
  if (value === "") return null;
  if (field.kind === "select" || field.kind === "radio") {
    const wanted = squash(value);
    return field.options.find((option) => squash(option) === wanted) ?? null;
  }
  if (field.kind === "checkbox") return AFFIRMATIVE_RE.test(value) ? "true" : "";
  return value;
}

type Pending = { index: number; field: FieldDescriptor };

/**
 * Decides every value for a form: rules first (name parts, contact details, links, resume input),
 * saved answers by label second, then one AI call for the rest. A required field nobody can fill
 * becomes a question; optional ones stay empty. Text the AI wrote is checked against the profile
 * before it may be used.
 */
export async function planFields(
  fields: FieldDescriptor[],
  job: Triage,
  profile: Profile,
  ai: Ai,
): Promise<FieldPlan> {
  const values = new Map<number, string>();
  const resumeFieldIds: string[] = [];
  // Questions in field order; the first one wins.
  const questions = new Map<number, string>();
  const pending: Pending[] = [];

  fields.forEach((field, index) => {
    if (field.kind === "file") {
      if (RESUME_LABEL_RE.test(field.label)) resumeFieldIds.push(field.id);
      // Phase 2 has no cover-letter file (or any other upload), so a required one needs the user.
      else if (field.required) questions.set(index, field.label);
      return;
    }

    if (field.kind === "checkbox" && AGREE_LABEL_RE.test(field.label)) {
      const question = agreeQuestion(field.label);
      const saved = profile.answers[normaliseLabel(question)];
      if (saved !== undefined) {
        if (usableValue(field, saved) === "true") values.set(index, "true");
      } else if (field.required) {
        questions.set(index, question);
      }
      return;
    }

    const rule = RULES.find((r) => r.applies(field));
    const ruleValue = rule?.value(profile)?.trim() ?? "";
    if (ruleValue !== "") {
      values.set(index, ruleValue);
      return;
    }

    const saved = profile.answers[normaliseLabel(field.label)];
    const usable = saved === undefined ? null : usableValue(field, saved);
    if (usable !== null) {
      if (usable !== "") values.set(index, usable);
      return;
    }

    pending.push({ index, field });
  });

  const generatedIndexes: number[] = [];
  if (pending.length > 0) {
    const result = await ai.answerFormFields(
      pending.map((p) => p.field),
      job,
      profile,
    );
    const byId = new Map<string, (typeof result.answers)[number]>();
    for (const answer of result.answers) if (!byId.has(answer.id)) byId.set(answer.id, answer);

    for (const { index, field } of pending) {
      const answer = byId.get(field.id);
      const usable = !answer || answer.source === "unknown" ? null : usableValue(field, answer.value);
      if (usable === null) {
        if (field.required) questions.set(index, field.label);
      } else if (usable !== "") {
        values.set(index, usable);
        generatedIndexes.push(index);
      }
    }
  }

  // The model's own label for where a value came from is not trusted: every value it supplied is
  // checked, whether it says "profile", "answer" or "generated".
  const unsupported = new Set<string>();
  const rejectedValues: string[] = [];
  for (const index of generatedIndexes) {
    const value = values.get(index) ?? "";
    const check = checkClaims(value, profile, job);
    if (check.ok) continue;
    values.delete(index);
    rejectedValues.push(value);
    for (const item of check.unsupported) unsupported.add(item);
  }

  let question: string | null = null;
  if (unsupported.size > 0) {
    question = describeUnsupported(
      { subject: "", body: rejectedValues.join("\n"), factsUsed: [], unknownQuestion: null },
      [...unsupported],
    );
  } else if (questions.size > 0) {
    const firstIndex = Math.min(...questions.keys());
    question = questions.get(firstIndex) ?? null;
  }

  const fills: FieldPlan["fills"] = [];
  fields.forEach((field, index) => {
    const value = values.get(index);
    if (value !== undefined) fills.push({ id: field.id, value });
  });
  return { fills, resumeFieldIds, question, unsupported: [...unsupported] };
}
