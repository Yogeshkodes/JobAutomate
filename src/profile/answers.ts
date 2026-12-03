// Whole first word only, so "yo" and "yesterday" are not a yes. Shared by the pipeline's reply check
// and the form planner so a "yes" means the same thing everywhere (the planner uses it for consent).
export const AFFIRMATIVE_RE = /^\s*(?:yes|y|haan|ha|confirm|confirmed|correct|true)\b/i;

export function isAffirmative(answer: string): boolean {
  return AFFIRMATIVE_RE.test(answer);
}
