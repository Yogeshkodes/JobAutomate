import { z } from "zod";
import type { Settings } from "../config/settings.js";
import type { FieldDescriptor } from "../forms/fields.js";
import type { JobInput } from "../intake/intake.js";
import type { Profile } from "../profile/schema.js";
import {
  EMAIL_RULES,
  FORM_RULES,
  describeForm,
  describeInput,
  describeJob,
  profileBlock,
  triageRules,
} from "./claude.js";
import type { ClaudeCodeCall, ClaudeCodeResult, ClaudeCodeRunner } from "./claudeCode/run.js";
import {
  AiRefusalError,
  EmailDraftSchema,
  FormAnswersSchema,
  TriageSchema,
  type Ai,
  type EmailDraft,
  type FormAnswers,
  type Triage,
} from "./types.js";

const CALL_TIMEOUT_MS = 180_000;

// Built once: the schemas never change while the app runs.
const TRIAGE_JSON_SCHEMA = z.toJSONSchema(TriageSchema);
const EMAIL_JSON_SCHEMA = z.toJSONSchema(EmailDraftSchema);
const FORM_JSON_SCHEMA = z.toJSONSchema(FormAnswersSchema);

// No stop reason or output text here: the message must stay free of the model's output.
function failParse(what: string): Error {
  return new Error(`The AI response could not be parsed as ${what}.`);
}

function parseResult<T>(res: ClaudeCodeResult, schema: z.ZodType<T>, what: string): T {
  if (res.refused) throw new AiRefusalError();
  const parsed = schema.safeParse(res.structuredOutput);
  if (!parsed.success) throw failParse(what);
  return parsed.data;
}

export function createClaudeCodeAi(runner: ClaudeCodeRunner, getSettings: () => Settings): Ai {
  function call(
    model: string,
    systemPrompt: string,
    content: ClaudeCodeCall["content"],
    jsonSchema: object,
  ): Promise<ClaudeCodeResult> {
    return runner.run({ model, systemPrompt, content, jsonSchema, tools: "none", priority: "ai", timeoutMs: CALL_TIMEOUT_MS });
  }

  return {
    async triage(input: JobInput, profile: Profile): Promise<Triage> {
      const res = await call(
        getSettings().models.triage,
        `${profileBlock(profile)}\n\n${triageRules(input.kind)}`,
        describeInput(input),
        TRIAGE_JSON_SCHEMA,
      );
      const triage = parseResult(res, TriageSchema, "a triage result");
      // Same rule as the API path: the original text is the source of truth, not the model's copy.
      return input.kind === "text" ? { ...triage, postText: input.text } : triage;
    },

    async writeEmail(job: Triage, profile: Profile, resumeLabel: string): Promise<EmailDraft> {
      const res = await call(
        getSettings().models.writing,
        `${profileBlock(profile)}\n\n${EMAIL_RULES}`,
        [{ type: "text", text: describeJob(job, resumeLabel) }],
        EMAIL_JSON_SCHEMA,
      );
      return parseResult(res, EmailDraftSchema, "an email draft");
    },

    async answerFormFields(fields: FieldDescriptor[], job: Triage, profile: Profile): Promise<FormAnswers> {
      const res = await call(
        getSettings().models.writing,
        `${profileBlock(profile)}\n\n${FORM_RULES}`,
        [{ type: "text", text: describeForm(fields, job) }],
        FORM_JSON_SCHEMA,
      );
      return parseResult(res, FormAnswersSchema, "form answers");
    },
  };
}
