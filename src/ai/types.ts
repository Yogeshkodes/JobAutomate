import { z } from "zod";
import type { FieldDescriptor } from "../forms/fields.js";
import type { JobInput } from "../intake/intake.js";
import type { Profile } from "../profile/schema.js";

export const TriageSchema = z.object({
  company: z.string(),
  role: z.string(),
  location: z.string().nullable(),
  isRemote: z.boolean(),
  contactEmails: z.array(z.string()),
  applyUrls: z.array(z.string()),
  requirements: z.array(z.string()),
  fitScore: z.number(),
  fitReason: z.string(),
  resumeId: z.string().nullable(),
  // The job text as read; for screenshots this is the transcribed text.
  postText: z.string(),
});
export type Triage = z.infer<typeof TriageSchema>;

export const EmailDraftSchema = z.object({
  subject: z.string(),
  body: z.string(),
  // Verbatim snippets from the profile or job post that the email relies on.
  factsUsed: z.array(z.string()),
  // Set when the post asks for something the profile cannot answer (e.g. "current CTC").
  unknownQuestion: z.string().nullable(),
});
export type EmailDraft = z.infer<typeof EmailDraftSchema>;

export const FormAnswersSchema = z.object({
  answers: z.array(
    z.object({
      // The id of a field exactly as listed in the request.
      id: z.string(),
      // Empty when source is "unknown". For a select or radio, one of the listed options verbatim.
      value: z.string(),
      source: z.enum(["profile", "answer", "generated", "unknown"]),
    }),
  ),
});
export type FormAnswers = z.infer<typeof FormAnswersSchema>;

export interface Ai {
  triage(input: JobInput, profile: Profile): Promise<Triage>;
  writeEmail(job: Triage, profile: Profile, resumeLabel: string): Promise<EmailDraft>;
  /** Answers the fields of an application form from the profile; "unknown" where it cannot. */
  answerFormFields(fields: FieldDescriptor[], job: Triage, profile: Profile): Promise<FormAnswers>;
}

export class AiRefusalError extends Error {
  constructor(message = "The AI model declined to process this request.") {
    super(message);
    this.name = "AiRefusalError";
  }
}

/** Thrown by the stub AI and email sender until the API key and Gmail password are saved. */
export class SetupRequiredError extends Error {
  constructor(message = "Finish setup first") {
    super(message);
    this.name = "SetupRequiredError";
  }
}
