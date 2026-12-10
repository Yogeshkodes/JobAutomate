import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { EMAIL_RULES, FORM_RULES, profileBlock, triageRules } from "../../src/ai/claude.js";
import { createClaudeCodeAi } from "../../src/ai/claudeCodeAi.js";
import type { ClaudeCodeCall, ClaudeCodeResult, ClaudeCodeRunner } from "../../src/ai/claudeCode/run.js";
import { LOGIN_GATE_OFF } from "../helpers/fakeClaudeCodeRunner.js";
import { AiRefusalError, EmailDraftSchema, FormAnswersSchema, TriageSchema, type Triage } from "../../src/ai/types.js";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";

const profile: Profile = {
  ...emptyProfile(),
  fullName: "Asha Verma",
  email: "asha@example.com",
  resumes: [{ id: "r1", label: "Frontend", fileName: "frontend.pdf" }],
};

const triageResult: Triage = {
  company: "Acme",
  role: "React Developer",
  location: "Pune",
  isRemote: false,
  contactEmails: ["hr@acme.com"],
  applyUrls: [],
  requirements: ["React"],
  fitScore: 80,
  fitReason: "Matches React skills",
  resumeId: "r1",
  postText: "model copy",
};

const emailResult = { subject: "Application", body: "Hello", factsUsed: ["React"], unknownQuestion: null };
const formResult = { answers: [{ id: "why", value: "Because React", source: "generated" }] };

const fields: FieldDescriptor[] = [
  { id: "why", label: "Why us?", kind: "textarea", required: true, options: [], optionTokens: [], name: "why" },
];

function result(over: Partial<ClaudeCodeResult>): ClaudeCodeResult {
  return { structuredOutput: undefined, text: "", toolResultUrls: [], webSearchCalls: 0, refused: false, ...over };
}

function makeRunner(res: ClaudeCodeResult) {
  const run = vi.fn<(call: ClaudeCodeCall) => Promise<ClaudeCodeResult>>().mockResolvedValue(res);
  const runner: ClaudeCodeRunner = { run, close: async () => {}, limitedUntil: () => null, setLoginBlock: () => {}, ...LOGIN_GATE_OFF };
  return { runner, run };
}

function aiFor(res: ClaudeCodeResult) {
  const { runner, run } = makeRunner(res);
  const ai = createClaudeCodeAi(runner, () => DEFAULT_SETTINGS);
  return { ai, run, call: () => run.mock.calls[0]![0] };
}

const textInput = { kind: "text", text: "Real post, mail hr@acme.com", url: null } as const;

describe("createClaudeCodeAi", () => {
  test("triage sends the triage model, the same system prompt as the API path, the TriageSchema JSON schema and no tools", async () => {
    const { ai, call } = aiFor(result({ structuredOutput: triageResult }));
    await ai.triage(textInput, profile);
    const sent = call();
    expect(sent.model).toBe(DEFAULT_SETTINGS.models.triage);
    expect(sent.systemPrompt).toBe(`${profileBlock(profile)}\n\n${triageRules("text")}`);
    expect(sent.jsonSchema).toEqual(z.toJSONSchema(TriageSchema));
    expect(sent.tools).toBe("none");
    expect(sent.priority).toBe("ai");
    expect(sent.timeoutMs).toBe(180_000);
    expect(JSON.stringify(sent.content)).toContain("<job_post>");
  });

  test("text triage keeps the original post text", async () => {
    const { ai } = aiFor(result({ structuredOutput: triageResult }));
    const out = await ai.triage(textInput, profile);
    expect(out.postText).toBe("Real post, mail hr@acme.com");
    expect(out.company).toBe("Acme");
  });

  test("screenshot triage sends the image block and keeps the transcription", async () => {
    const { ai, call } = aiFor(result({ structuredOutput: { ...triageResult, postText: "transcribed" } }));
    const out = await ai.triage({ kind: "image", mediaType: "image/png", base64: "AAAA", note: "" }, profile);
    expect(call().content[0]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "AAAA" },
    });
    expect(call().systemPrompt).toContain(triageRules("image"));
    expect(out.postText).toBe("transcribed");
  });

  test("writeEmail uses the writing model, the email rules and the EmailDraftSchema", async () => {
    const { ai, call } = aiFor(result({ structuredOutput: emailResult }));
    const draft = await ai.writeEmail(triageResult, profile, "Frontend");
    const sent = call();
    expect(sent.model).toBe(DEFAULT_SETTINGS.models.writing);
    expect(sent.systemPrompt).toBe(`${profileBlock(profile)}\n\n${EMAIL_RULES}`);
    expect(sent.jsonSchema).toEqual(z.toJSONSchema(EmailDraftSchema));
    expect(sent.tools).toBe("none");
    expect(sent.priority).toBe("ai");
    expect(sent.timeoutMs).toBe(180_000);
    expect(JSON.stringify(sent.content)).toContain("Frontend");
    expect(draft).toEqual(emailResult);
  });

  test("answerFormFields uses the writing model, the form rules and the FormAnswersSchema", async () => {
    const { ai, call } = aiFor(result({ structuredOutput: formResult }));
    const out = await ai.answerFormFields(fields, triageResult, profile);
    const sent = call();
    expect(sent.model).toBe(DEFAULT_SETTINGS.models.writing);
    expect(sent.systemPrompt).toBe(`${profileBlock(profile)}\n\n${FORM_RULES}`);
    expect(sent.jsonSchema).toEqual(z.toJSONSchema(FormAnswersSchema));
    expect(sent.tools).toBe("none");
    expect(JSON.stringify(sent.content)).toContain("<form_fields>");
    expect(out).toEqual(formResult);
  });

  test("reads the models from the settings on every call", async () => {
    const { runner, run } = makeRunner(result({ structuredOutput: emailResult }));
    let writing = "model-a";
    const ai = createClaudeCodeAi(runner, () => ({
      ...DEFAULT_SETTINGS,
      models: { ...DEFAULT_SETTINGS.models, writing },
    }));
    await ai.writeEmail(triageResult, profile, "Frontend");
    writing = "model-b";
    await ai.writeEmail(triageResult, profile, "Frontend");
    expect(run.mock.calls.map((c) => c[0].model)).toEqual(["model-a", "model-b"]);
  });

  test("a refused result throws AiRefusalError for every job", async () => {
    const { ai } = aiFor(result({ refused: true }));
    await expect(ai.triage(textInput, profile)).rejects.toBeInstanceOf(AiRefusalError);
    await expect(ai.writeEmail(triageResult, profile, "Frontend")).rejects.toBeInstanceOf(AiRefusalError);
    await expect(ai.answerFormFields(fields, triageResult, profile)).rejects.toBeInstanceOf(AiRefusalError);
  });

  test("missing structured output throws the could-not-be-parsed error", async () => {
    const { ai } = aiFor(result({ structuredOutput: undefined, text: "some prose" }));
    await expect(ai.triage(textInput, profile)).rejects.toThrow(/could not be parsed as a triage result/);
    await expect(ai.writeEmail(triageResult, profile, "Frontend")).rejects.toThrow(
      /could not be parsed as an email draft/,
    );
    await expect(ai.answerFormFields(fields, triageResult, profile)).rejects.toThrow(
      /could not be parsed as form answers/,
    );
  });

  test("structured output that fails Zod parsing throws the same error without echoing the output", async () => {
    const { ai } = aiFor(result({ structuredOutput: { company: "Acme secret-marker" } }));
    const failure = ai.triage(textInput, profile);
    await expect(failure).rejects.toThrow(/could not be parsed as a triage result/);
    await expect(failure).rejects.not.toThrow(/secret-marker/);
  });

  test("a runner error passes through unchanged", async () => {
    const boom = new Error("limit");
    const run = vi.fn().mockRejectedValue(boom);
    const ai = createClaudeCodeAi({ run, close: async () => {}, limitedUntil: () => null, setLoginBlock: () => {}, ...LOGIN_GATE_OFF }, () => DEFAULT_SETTINGS);
    await expect(ai.triage(textInput, profile)).rejects.toBe(boom);
  });
});
