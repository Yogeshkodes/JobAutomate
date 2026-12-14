import {
  generateExtensionToken,
  isClaudeCodeLoginToken,
  LOGIN_TOKEN_MESSAGE,
  MAX_EXTRA_API_KEYS,
  MAX_SUBSCRIPTION_TOKENS,
  NOT_SUBSCRIPTION_TOKEN_MESSAGE,
  SaveSecretsSchema,
  type Secrets,
} from "../config/secrets.js";
import { SettingsSchema, type Settings } from "../config/settings.js";
import { emptyProfile, ProfileSchema, type Profile } from "../profile/schema.js";

export type EduRow = {
  degree: string;
  field: string;
  institution: string;
  startYear: string;
  endYear: string;
  score: string;
};
export type ExpRow = { company: string; title: string; start: string; end: string; highlights: string };
export type AnswerRow = { key: string; value: string };

/** Everything the setup form shows, as the strings a user typed. Secrets are never part of it. */
export type SetupForm = {
  gmailAddress: string;
  fullName: string;
  email: string;
  phone: string;
  location: string;
  linkedin: string;
  github: string;
  portfolio: string;
  summary: string;
  skills: string;
  education: EduRow[];
  experience: ExpRow[];
  answers: AnswerRow[];
  practiceMode: boolean;
  fitThreshold: string;
  dailyEmailCap: string;
  dailyFormCap: string;
  /** "off" | "assisted" | "auto" as submitted; anything else is rejected by the settings schema. */
  portalApplyMode: string;
  dailyPortalCap: string;
  portalPacingSeconds: string;
  allowAccountCreation: boolean;
  browserHeadless: boolean;
  /** "api" | "subscription" as submitted; "" when the page had no such choice (opened before it existed). */
  aiMode: string;
  claudeCommand: string;
  useApiKeysWhenLimited: boolean;
};

export type FieldErrors = Record<string, string>;

/** Raw multipart/urlencoded body as Hono returns it with `{ all: true }`. */
export type RawBody = Record<string, unknown>;

const PRESET_ANSWERS = ["notice period", "current ctc", "expected ctc", "relocation", "work authorisation"];

export const blankEdu = (): EduRow => ({ degree: "", field: "", institution: "", startYear: "", endYear: "", score: "" });
export const blankExp = (): ExpRow => ({ company: "", title: "", start: "", end: "", highlights: "" });

export function formFromStored(secrets: Secrets | null, profile: Profile | null, settings: Settings): SetupForm {
  const p = profile ?? emptyProfile();
  const stored = Object.entries(p.answers).map(([key, value]) => ({ key, value }));
  const have = new Set(stored.map((a) => a.key.toLowerCase()));
  const presets = PRESET_ANSWERS.filter((k) => !have.has(k)).map((key) => ({ key, value: "" }));
  return {
    gmailAddress: secrets?.gmailAddress ?? "",
    fullName: p.fullName,
    email: p.email,
    phone: p.phone,
    location: p.location,
    linkedin: p.links.linkedin ?? "",
    github: p.links.github ?? "",
    portfolio: p.links.portfolio ?? "",
    summary: p.summary,
    skills: p.skills.join(", "),
    education: [
      ...p.education.map((e) => ({
        degree: e.degree,
        field: e.field,
        institution: e.institution,
        startYear: String(e.startYear),
        endYear: String(e.endYear),
        score: e.score ?? "",
      })),
      blankEdu(),
    ],
    experience: [
      ...p.experience.map((e) => ({
        company: e.company,
        title: e.title,
        start: e.start,
        end: e.end ?? "",
        highlights: e.highlights.join("\n"),
      })),
      blankExp(),
    ],
    answers: [...stored, ...presets, { key: "", value: "" }],
    practiceMode: settings.practiceMode,
    fitThreshold: String(settings.fitThreshold),
    dailyEmailCap: String(settings.dailyCaps.email),
    dailyFormCap: String(settings.dailyCaps.form),
    portalApplyMode: settings.portalApplyMode,
    dailyPortalCap: String(settings.dailyCaps.portal),
    portalPacingSeconds: String(settings.portalPacingSeconds),
    allowAccountCreation: settings.allowAccountCreation,
    browserHeadless: settings.browserHeadless,
    aiMode: settings.ai.mode,
    claudeCommand: settings.ai.claudeCommand,
    useApiKeysWhenLimited: settings.ai.useApiKeysWhenLimited,
  };
}

function str(body: RawBody, name: string): string {
  const v = body[name];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === "string" ? first : "";
}

function list(body: RawBody, name: string): string[] {
  const v = body[name];
  const items = Array.isArray(v) ? v : v === undefined ? [] : [v];
  return items.map((i) => (typeof i === "string" ? i : ""));
}

export type SubmittedSetup = {
  form: SetupForm;
  apiKey: string;
  /** The extra keys textarea as typed: one key per line. Blank keeps the stored extra keys. */
  extraApiKeys: string;
  /** The "Remove the saved extra keys" checkbox. */
  removeExtraApiKeys: boolean;
  /** The subscription tokens textarea as typed: one token per line. Blank keeps the stored tokens. */
  subscriptionTokens: string;
  /** The "Remove the saved tokens" checkbox. */
  removeSubscriptionTokens: boolean;
  appPassword: string;
  botToken: string;
};

export function readSetupBody(body: RawBody): SubmittedSetup {
  const rows = <T>(names: string[], make: (cells: string[]) => T): T[] => {
    const columns = names.map((n) => list(body, n));
    const count = Math.max(0, ...columns.map((c) => c.length));
    return Array.from({ length: count }, (_, i) => make(columns.map((c) => c[i] ?? "")));
  };
  return {
    apiKey: str(body, "anthropicApiKey").trim(),
    extraApiKeys: str(body, "extraAnthropicApiKeys"),
    removeExtraApiKeys: str(body, "removeExtraAnthropicApiKeys") !== "",
    subscriptionTokens: str(body, SUBSCRIPTION_TOKENS_FIELD),
    removeSubscriptionTokens: str(body, "removeClaudeSubscriptionTokens") !== "",
    appPassword: str(body, "gmailAppPassword").trim(),
    botToken: str(body, "telegramBotToken").trim(),
    form: {
      gmailAddress: str(body, "gmailAddress").trim(),
      fullName: str(body, "fullName").trim(),
      email: str(body, "email").trim(),
      phone: str(body, "phone").trim(),
      location: str(body, "location").trim(),
      linkedin: str(body, "linkedin").trim(),
      github: str(body, "github").trim(),
      portfolio: str(body, "portfolio").trim(),
      summary: str(body, "summary").trim(),
      skills: str(body, "skills"),
      education: rows(
        ["eduDegree", "eduField", "eduInstitution", "eduStartYear", "eduEndYear", "eduScore"],
        ([degree, field, institution, startYear, endYear, score]) => ({
          degree: degree ?? "",
          field: field ?? "",
          institution: institution ?? "",
          startYear: startYear ?? "",
          endYear: endYear ?? "",
          score: score ?? "",
        }),
      ),
      experience: rows(
        ["expCompany", "expTitle", "expStart", "expEnd", "expHighlights"],
        ([company, title, start, end, highlights]) => ({
          company: company ?? "",
          title: title ?? "",
          start: start ?? "",
          end: end ?? "",
          highlights: highlights ?? "",
        }),
      ),
      answers: rows(["answerKey", "answerValue"], ([key, value]) => ({ key: key ?? "", value: value ?? "" })),
      practiceMode: str(body, "practiceMode") !== "",
      fitThreshold: str(body, "fitThreshold").trim(),
      dailyEmailCap: str(body, "dailyEmailCap").trim(),
      dailyFormCap: str(body, "dailyFormCap").trim(),
      portalApplyMode: str(body, "portalApplyMode").trim(),
      dailyPortalCap: str(body, "dailyPortalCap").trim(),
      portalPacingSeconds: str(body, "portalPacingSeconds").trim(),
      allowAccountCreation: str(body, "allowAccountCreation") !== "",
      browserHeadless: str(body, "browserHeadless") !== "",
      aiMode: str(body, "aiMode").trim(),
      claudeCommand: str(body, "claudeCommand").trim(),
      useApiKeysWhenLimited: str(body, "useApiKeysWhenLimited") !== "",
    },
  };
}

const num = (s: string): number => (s.trim() === "" ? Number.NaN : Number(s));
const optional = (s: string): string | undefined => (s.trim() === "" ? undefined : s.trim());
const isBlank = (row: Record<string, string>): boolean => Object.values(row).every((v) => v.trim() === "");

const FIELD_KEYS: Record<string, string> = {
  "dailyCaps.email": "dailyEmailCap",
  "dailyCaps.form": "dailyFormCap",
  "dailyCaps.portal": "dailyPortalCap",
  "ai.mode": "aiMode",
  "ai.claudeCommand": "claudeCommand",
};

export const API_KEY_REQUIRED_MESSAGE = "Enter an Anthropic API key, or choose your Claude subscription.";
export const CLAUDE_COMMAND_REQUIRED_MESSAGE = "Enter the command that starts Claude Code (usually claude).";

function addIssues(errors: FieldErrors, issues: readonly { path: PropertyKey[]; message: string }[], prefix = ""): void {
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    const mapped = FIELD_KEYS[key] ?? key;
    errors[`${prefix}${mapped}`] ??= issue.message;
  }
}

export const EXTRA_KEYS_FIELD = "extraAnthropicApiKeys";

/**
 * Reads the extra keys textarea. Problems name the line number only, never the line, because the
 * line is a secret. Duplicates and copies of the main key are dropped.
 */
function parseExtraKeys(raw: string, mainKey: string): { keys: string[] } | { error: string } {
  const problems: string[] = [];
  const keys: string[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    const key = line.trim();
    if (key === "") continue;
    if (/\s/.test(key)) problems.push(`Line ${index + 1}: a key must not contain spaces.`);
    else if (isClaudeCodeLoginToken(key)) problems.push(`Line ${index + 1}: ${LOGIN_TOKEN_MESSAGE}`);
    else if (key !== mainKey && !keys.includes(key)) keys.push(key);
  }
  if (problems.length > 0) return { error: problems.join(" ") };
  if (keys.length > MAX_EXTRA_API_KEYS) return { error: `Enter at most ${MAX_EXTRA_API_KEYS} extra keys.` };
  return { keys };
}

export const SUBSCRIPTION_TOKENS_FIELD = "claudeSubscriptionTokens";

/** Reads the subscription tokens textarea. Like the extra keys, problems name the line number only. */
function parseSubscriptionTokens(raw: string): { tokens: string[] } | { error: string } {
  const problems: string[] = [];
  const tokens: string[] = [];
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    const token = line.trim();
    if (token === "") continue;
    if (/\s/.test(token)) problems.push(`Line ${index + 1}: a token must not contain spaces.`);
    else if (!isClaudeCodeLoginToken(token)) problems.push(`Line ${index + 1}: ${NOT_SUBSCRIPTION_TOKEN_MESSAGE}`);
    else if (!tokens.includes(token)) tokens.push(token);
  }
  if (problems.length > 0) return { error: problems.join(" ") };
  if (tokens.length > MAX_SUBSCRIPTION_TOKENS) return { error: `Enter at most ${MAX_SUBSCRIPTION_TOKENS} tokens.` };
  return { tokens };
}

export type ParsedSetup =
  | { ok: true; secrets: Secrets; profile: Profile; settings: Settings }
  | { ok: false; errors: FieldErrors };

/**
 * Validates the whole form against the zod schemas. A blank secret keeps the stored one. The chat id
 * is never part of the form (only pairing or Unpair changes it), and the extension token is created
 * here only when none exists yet; `makeToken` is injectable for tests.
 */
export function parseSetup(
  submitted: SubmittedSetup,
  existing: { secrets: Secrets | null; profile: Profile | null; settings: Settings },
  makeToken: () => string = generateExtensionToken,
): ParsedSetup {
  const { form } = submitted;
  const errors: FieldErrors = {};

  const anthropicApiKey = submitted.apiKey || existing.secrets?.anthropicApiKey || undefined;
  // Typed keys replace the stored ones; a blank box keeps them unless the remove box is ticked.
  let extraKeys = submitted.removeExtraApiKeys ? [] : (existing.secrets?.extraAnthropicApiKeys ?? []);
  if (submitted.extraApiKeys.trim() !== "") {
    const extra = parseExtraKeys(submitted.extraApiKeys, anthropicApiKey ?? "");
    if ("error" in extra) errors[EXTRA_KEYS_FIELD] = extra.error;
    else extraKeys = extra.keys;
  }
  extraKeys = extraKeys.filter((key) => key !== anthropicApiKey);

  let subscriptionTokens = submitted.removeSubscriptionTokens ? [] : (existing.secrets?.claudeSubscriptionTokens ?? []);
  if (submitted.subscriptionTokens.trim() !== "") {
    const typed = parseSubscriptionTokens(submitted.subscriptionTokens);
    if ("error" in typed) errors[SUBSCRIPTION_TOKENS_FIELD] = typed.error;
    else subscriptionTokens = typed.tokens;
  }

  // A page without the choice (opened before it existed) keeps the stored ai settings.
  const aiPosted = form.aiMode !== "";
  const mode = aiPosted ? form.aiMode : existing.settings.ai.mode;
  const hasApiKeys = anthropicApiKey !== undefined || extraKeys.length > 0;
  if (mode === "api" && !hasApiKeys) errors["anthropicApiKey"] = API_KEY_REQUIRED_MESSAGE;
  if (aiPosted && form.claudeCommand === "") errors["claudeCommand"] = CLAUDE_COMMAND_REQUIRED_MESSAGE;

  const secrets = SaveSecretsSchema.safeParse({
    ...(anthropicApiKey !== undefined ? { anthropicApiKey } : {}),
    ...(extraKeys.length > 0 ? { extraAnthropicApiKeys: extraKeys } : {}),
    ...(subscriptionTokens.length > 0 ? { claudeSubscriptionTokens: subscriptionTokens } : {}),
    gmailAddress: form.gmailAddress || existing.secrets?.gmailAddress || "",
    gmailAppPassword: submitted.appPassword || existing.secrets?.gmailAppPassword || "",
    telegramBotToken: submitted.botToken || existing.secrets?.telegramBotToken,
    telegramChatId: existing.secrets?.telegramChatId,
    extensionToken: existing.secrets?.extensionToken ?? makeToken(),
  });
  if (!secrets.success) {
    // Only the path and zod's generic message are shown, never the value. Extra key problems are
    // shown at the textarea, since its lines are never sent back.
    addIssues(
      errors,
      secrets.error.issues.map((i) => ({
        path: i.path[0] === EXTRA_KEYS_FIELD || i.path[0] === SUBSCRIPTION_TOKENS_FIELD ? [i.path[0]] : i.path,
        message: i.message,
      })),
    );
  }

  const prior = existing.profile ?? emptyProfile();
  const eduRows = form.education.map((r, i) => ({ r, i })).filter(({ r }) => !isBlank({ ...r }));
  const expRows = form.experience.map((r, i) => ({ r, i })).filter(({ r }) => !isBlank({ ...r }));

  const profile = ProfileSchema.safeParse({
    fullName: form.fullName,
    email: form.email,
    phone: form.phone,
    location: form.location,
    links: {
      linkedin: optional(form.linkedin),
      github: optional(form.github),
      portfolio: optional(form.portfolio),
    },
    summary: form.summary,
    education: eduRows.map(({ r }) => ({
      degree: r.degree.trim(),
      field: r.field.trim(),
      institution: r.institution.trim(),
      startYear: num(r.startYear),
      endYear: num(r.endYear),
      score: optional(r.score),
    })),
    experience: expRows.map(({ r }) => ({
      company: r.company.trim(),
      title: r.title.trim(),
      start: r.start.trim(),
      end: optional(r.end),
      highlights: r.highlights
        .split(/\r?\n/)
        .map((h) => h.trim())
        .filter((h) => h !== ""),
    })),
    skills: form.skills
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
    answers: Object.fromEntries(
      form.answers
        .map((a) => [a.key.trim(), a.value.trim()] as const)
        .filter(([key, value]) => key !== "" && value !== ""),
    ),
    resumes: prior.resumes,
  });
  if (!profile.success) {
    addIssues(
      errors,
      profile.error.issues.map((issue) => {
        // Point education/experience errors at the form row the user sees, not the filtered index.
        const [group, idx, ...rest] = issue.path;
        const rows = group === "education" ? eduRows : group === "experience" ? expRows : null;
        const row = rows && typeof idx === "number" ? rows[idx] : undefined;
        if (group !== undefined && row) {
          return { path: [group, row.i, ...rest], message: issue.message };
        }
        return { path: issue.path, message: issue.message };
      }),
    );
  }

  const settings = SettingsSchema.safeParse({
    ...existing.settings,
    practiceMode: form.practiceMode,
    fitThreshold: num(form.fitThreshold),
    // A blank form cap (for example from a page opened before this setting existed) keeps the stored value.
    dailyCaps: {
      email: num(form.dailyEmailCap),
      form: form.dailyFormCap === "" ? existing.settings.dailyCaps.form : num(form.dailyFormCap),
      portal: form.dailyPortalCap === "" ? existing.settings.dailyCaps.portal : num(form.dailyPortalCap),
    },
    // Blank portal fields (a page opened before they existed) keep the stored values.
    portalApplyMode: form.portalApplyMode === "" ? existing.settings.portalApplyMode : form.portalApplyMode,
    portalPacingSeconds:
      form.portalPacingSeconds === "" ? existing.settings.portalPacingSeconds : num(form.portalPacingSeconds),
    allowAccountCreation: form.allowAccountCreation,
    browserHeadless: form.browserHeadless,
    ai: aiPosted
      ? {
          mode: form.aiMode,
          claudeCommand: form.claudeCommand,
          // The backup needs a key to fall back to; the checkbox is disabled on the page without one.
          useApiKeysWhenLimited: hasApiKeys && form.useApiKeysWhenLimited,
        }
      : existing.settings.ai,
  });
  if (!settings.success) {
    addIssues(errors, settings.error.issues.map((i) => ({ path: i.path, message: i.message })));
  }

  if (!secrets.success || !profile.success || !settings.success || Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, secrets: secrets.data, profile: profile.data, settings: settings.data };
}
