import { describe, expect, test } from "vitest";
import type { Ai, FormAnswers, Triage } from "../../src/ai/types.js";
import type { FieldDescriptor } from "../../src/forms/fields.js";
import { planFields } from "../../src/forms/mapFields.js";
import { FACT_CHECK_QUESTION_PREFIX } from "../../src/guard/factCheck.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";

const profile: Profile = {
  ...emptyProfile(),
  fullName: "Asha Kumari Rao",
  email: "asha@example.com",
  phone: "+91 98765 43210",
  location: "Pune, India",
  links: {
    linkedin: "https://www.linkedin.com/in/asharao",
    github: "https://github.com/asharao",
    portfolio: "https://asha.dev",
  },
  summary: "Backend engineer with 5 years of experience building APIs.",
  skills: ["TypeScript", "PostgreSQL"],
  resumes: [{ id: "r1", label: "Backend", fileName: "backend.pdf" }],
  answers: { "expected ctc": "12 LPA" },
};

const job: Triage = {
  company: "Acme",
  role: "Backend Engineer",
  location: "Pune",
  isRemote: false,
  contactEmails: [],
  applyUrls: ["https://acme.com/apply"],
  requirements: ["TypeScript"],
  fitScore: 80,
  fitReason: "good",
  resumeId: "r1",
  postText: "Acme is hiring a Backend Engineer with 3+ years of experience.",
};

function field(overrides: Partial<FieldDescriptor> & Pick<FieldDescriptor, "id" | "label">): FieldDescriptor {
  return { kind: "text", required: false, options: [], optionTokens: [], name: overrides.id, ...overrides };
}

class FakeAi implements Ai {
  calls: FieldDescriptor[][] = [];
  result: FormAnswers = { answers: [] };

  async triage(): Promise<Triage> {
    throw new Error("not used");
  }
  async writeEmail(): Promise<never> {
    throw new Error("not used");
  }
  async answerFormFields(fields: FieldDescriptor[]): Promise<FormAnswers> {
    this.calls.push(fields);
    return this.result;
  }
}

describe("planFields rules", () => {
  test("fills name, email, phone and the resume input without an AI call", async () => {
    const ai = new FakeAi();
    const fields = [
      field({ id: "name", label: "Full name", required: true }),
      field({ id: "email", label: "Email", kind: "email", required: true }),
      field({ id: "phone", label: "Phone number", kind: "tel", required: true }),
      field({ id: "cv", label: "Resume/CV", kind: "file", required: true }),
    ];
    const plan = await planFields(fields, job, profile, ai);
    expect(plan).toEqual({
      fills: [
        { id: "name", value: "Asha Kumari Rao" },
        { id: "email", value: "asha@example.com" },
        { id: "phone", value: "+91 98765 43210" },
      ],
      resumeFieldIds: ["cv"],
      question: null,
      unsupported: [],
    });
    expect(ai.calls).toHaveLength(0);
  });

  test("splits the full name into first and last name", async () => {
    const ai = new FakeAi();
    const plan = await planFields(
      [
        field({ id: "first", label: "First name", required: true }),
        field({ id: "last", label: "Last Name", required: true }),
        field({ id: "given", label: "Given name" }),
        field({ id: "surname", label: "Surname" }),
      ],
      job,
      profile,
      ai,
    );
    expect(plan.fills).toEqual([
      { id: "first", value: "Asha" },
      { id: "last", value: "Rao" },
      { id: "given", value: "Asha" },
      { id: "surname", value: "Rao" },
    ]);
    expect(ai.calls).toHaveLength(0);
  });

  test("fills location and the LinkedIn, GitHub and portfolio links", async () => {
    const ai = new FakeAi();
    const plan = await planFields(
      [
        field({ id: "loc", label: "Current location" }),
        field({ id: "li", label: "LinkedIn profile", kind: "url" }),
        field({ id: "gh", label: "GitHub" }),
        field({ id: "site", label: "Portfolio / website", kind: "url" }),
      ],
      job,
      profile,
      ai,
    );
    expect(plan.fills).toEqual([
      { id: "loc", value: "Pune, India" },
      { id: "li", value: "https://www.linkedin.com/in/asharao" },
      { id: "gh", value: "https://github.com/asharao" },
      { id: "site", value: "https://asha.dev" },
    ]);
    expect(ai.calls).toHaveLength(0);
  });

  test("a rule whose profile value is empty falls through to the AI instead of filling nothing", async () => {
    const ai = new FakeAi();
    const bare: Profile = { ...profile, links: {} };
    await planFields([field({ id: "gh", label: "GitHub" })], job, bare, ai);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]?.map((f) => f.id)).toEqual(["gh"]);
  });

  test("a required cover-letter file becomes a question, an optional one is left empty", async () => {
    const ai = new FakeAi();
    const optional = await planFields([field({ id: "cl", label: "Cover letter", kind: "file" })], job, profile, ai);
    expect(optional).toEqual({ fills: [], resumeFieldIds: [], question: null, unsupported: [] });

    const required = await planFields(
      [field({ id: "cl", label: "Cover letter", kind: "file", required: true })],
      job,
      profile,
      ai,
    );
    expect(required.question).toBe("Cover letter");
    expect(ai.calls).toHaveLength(0);
  });
});

describe("planFields saved answers", () => {
  test("uses a saved answer matched by normalised label, without an AI call", async () => {
    const ai = new FakeAi();
    const plan = await planFields([field({ id: "ctc", label: "  Expected CTC ", required: true })], job, profile, ai);
    expect(plan.fills).toEqual([{ id: "ctc", value: "12 LPA" }]);
    expect(plan.question).toBeNull();
    expect(ai.calls).toHaveLength(0);
  });

  test("a saved answer for a select must match one of its options, case-insensitively", async () => {
    const ai = new FakeAi();
    const withAnswer: Profile = { ...profile, answers: { "work authorization": "yes" } };
    const plan = await planFields(
      [field({ id: "auth", label: "Work authorization", kind: "select", options: ["Yes", "No"] })],
      job,
      withAnswer,
      ai,
    );
    expect(plan.fills).toEqual([{ id: "auth", value: "Yes" }]);
  });
});

describe("planFields AI", () => {
  test("sends only the remaining fields and accepts a free-text answer built from profile facts", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [
        {
          id: "why",
          value: "I am a backend engineer with 5 years of experience building APIs in TypeScript.",
          source: "generated",
        },
      ],
    };
    const plan = await planFields(
      [
        field({ id: "email", label: "Email", kind: "email", required: true }),
        field({ id: "why", label: "Why us?", kind: "textarea", required: true }),
      ],
      job,
      profile,
      ai,
    );
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]?.map((f) => f.id)).toEqual(["why"]);
    expect(plan.fills).toEqual([
      { id: "email", value: "asha@example.com" },
      { id: "why", value: "I am a backend engineer with 5 years of experience building APIs in TypeScript." },
    ]);
    expect(plan.question).toBeNull();
    expect(plan.unsupported).toEqual([]);
  });

  test("an invented number is unsupported: it is not filled and the fact-check question is asked", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [{ id: "why", value: "I bring 7 years of backend experience.", source: "generated" }],
    };
    const plan = await planFields(
      [field({ id: "why", label: "Why us?", kind: "textarea", required: true })],
      job,
      profile,
      ai,
    );
    expect(plan.unsupported).toEqual(["7"]);
    expect(plan.question).not.toBeNull();
    expect(plan.question?.startsWith(FACT_CHECK_QUESTION_PREFIX)).toBe(true);
    expect(plan.question).toContain("7 years");
    expect(plan.fills).toEqual([]);
  });

  test("the claim check ignores the source label the model gives its own answer", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "exp", value: "9", source: "profile" }] };
    const plan = await planFields(
      [field({ id: "exp", label: "Years of experience", kind: "number", required: true })],
      job,
      profile,
      ai,
    );
    expect(plan.unsupported).toEqual(["9"]);
    expect(plan.fills).toEqual([]);
  });

  test("a numbers-only answer already in the profile is fine", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "exp", value: "5", source: "profile" }] };
    const plan = await planFields(
      [field({ id: "exp", label: "Years of experience", kind: "number", required: true })],
      job,
      profile,
      ai,
    );
    expect(plan.fills).toEqual([{ id: "exp", value: "5" }]);
    expect(plan.unsupported).toEqual([]);
  });

  test("an option that is not in the list counts as unknown: a required select asks its label", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "notice", value: "Immediately", source: "generated" }] };
    const plan = await planFields(
      [field({ id: "notice", label: "Notice period", kind: "select", required: true, options: ["30 days", "60 days"] })],
      job,
      profile,
      ai,
    );
    expect(plan.question).toBe("Notice period");
    expect(plan.fills).toEqual([]);
  });

  const city = field({
    id: "city",
    label: "Preferred office",
    kind: "radio",
    required: true,
    options: ["Pune", "Mumbai"],
    optionTokens: ["pune", "mumbai"],
  });

  test("a listed option the model grounds in the profile is filled with the option's exact text", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "city", value: "pune", source: "profile" }] };
    const plan = await planFields([city], job, profile, ai);
    expect(plan.fills).toEqual([{ id: "city", value: "Pune" }]);
    expect(plan.question).toBeNull();
  });

  test("a choice the model marks 'generated' is unknown: a required radio asks its label", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "city", value: "Pune", source: "generated" }] };
    const plan = await planFields([city], job, profile, ai);
    expect(plan.fills).toEqual([]);
    expect(plan.question).toBe("Preferred office");
  });

  test("a 'generated' choice for an optional select is left empty and asks nothing", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "city", value: "Pune", source: "generated" }] };
    const plan = await planFields([{ ...city, kind: "select", required: false }], job, profile, ai);
    expect(plan).toEqual({ fills: [], resumeFieldIds: [], question: null, unsupported: [] });
  });

  test("a grounded choice whose digits are not in the profile is unsupported", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "exp", value: "3-5 years", source: "profile" }] };
    const plan = await planFields(
      [
        field({
          id: "exp",
          label: "Experience band",
          kind: "select",
          required: true,
          options: ["0-2 years", "3-5 years", "6+ years"],
        }),
      ],
      job,
      profile,
      ai,
    );
    expect(plan.fills).toEqual([]);
    expect(plan.unsupported.length).toBeGreaterThan(0);
    expect(plan.question?.startsWith(FACT_CHECK_QUESTION_PREFIX)).toBe(true);
  });

  test("an invented email or link in a free-text answer is unsupported", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [
        { id: "a", value: "Write to me at someone@else.com", source: "generated" },
        { id: "b", value: "See https://evil.example/me", source: "generated" },
      ],
    };
    const plan = await planFields(
      [field({ id: "a", label: "Best way to reach you" }), field({ id: "b", label: "Anything to share?" })],
      job,
      profile,
      ai,
    );
    expect(plan.fills).toEqual([]);
    expect(plan.unsupported).toEqual(expect.arrayContaining(["someone@else.com", "https://evil.example/me"]));
  });

  test("the fact-check question wins over an earlier required-label question", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [
        { id: "a", value: "", source: "unknown" },
        { id: "b", value: "I bring 7 years of experience.", source: "generated" },
      ],
    };
    const plan = await planFields(
      [field({ id: "a", label: "Current salary", required: true }), field({ id: "b", label: "Why us?", required: true })],
      job,
      profile,
      ai,
    );
    expect(plan.question?.startsWith(FACT_CHECK_QUESTION_PREFIX)).toBe(true);
  });

  test("a required field the model cannot answer asks for its label, the first one only", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [
        { id: "a", value: "", source: "unknown" },
        { id: "b", value: "", source: "unknown" },
      ],
    };
    const plan = await planFields(
      [
        field({ id: "a", label: "Current salary", required: true }),
        field({ id: "b", label: "Visa status", required: true }),
      ],
      job,
      profile,
      ai,
    );
    expect(plan.question).toBe("Current salary");
    expect(plan.unsupported).toEqual([]);
  });

  test("a field the model leaves out of its answer is unknown", async () => {
    const ai = new FakeAi();
    const plan = await planFields([field({ id: "a", label: "Current salary", required: true })], job, profile, ai);
    expect(plan.question).toBe("Current salary");
  });

  test("an optional field the model cannot answer is left empty and asks nothing", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "a", value: "", source: "unknown" }] };
    const plan = await planFields([field({ id: "a", label: "Anything else?", kind: "textarea" })], job, profile, ai);
    expect(plan).toEqual({ fills: [], resumeFieldIds: [], question: null, unsupported: [] });
  });

  test("answers for ids that are not in the request are ignored", async () => {
    const ai = new FakeAi();
    ai.result = {
      answers: [
        { id: "a", value: "Asha", source: "generated" },
        { id: "ghost", value: "x", source: "generated" },
      ],
    };
    const plan = await planFields([field({ id: "a", label: "Nickname" })], job, profile, ai);
    expect(plan.fills).toEqual([{ id: "a", value: "Asha" }]);
  });

  test("optional checkboxes never reach the AI: unticked unless a saved answer says yes", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "relocate", value: "true", source: "profile" }] };
    const saved: Profile = { ...profile, answers: { "send me job alerts": "Yes", "willing to relocate": "No" } };
    const plan = await planFields(
      [
        field({ id: "relocate", label: "Willing to relocate", kind: "checkbox" }),
        field({ id: "news", label: "Send me job alerts", kind: "checkbox" }),
        field({ id: "other", label: "Contact me about similar roles", kind: "checkbox" }),
      ],
      job,
      saved,
      ai,
    );
    expect(plan.fills).toEqual([{ id: "news", value: "true" }]);
    expect(plan.question).toBeNull();
    expect(ai.calls).toHaveLength(0);
  });
});

describe("planFields every required checkbox", () => {
  test.each([
    "I authorize Acme to contact my references",
    "I confirm the information above is accurate",
    "By submitting, I understand this is a legal application",
    "Subscribe to the newsletter",
  ])("%s becomes a question and skips the AI", async (label) => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "box", value: "true", source: "profile" }] };
    const plan = await planFields([field({ id: "box", label, kind: "checkbox", required: true })], job, profile, ai);
    expect(plan.question).toBe(`Do you agree to: ${label}?`);
    expect(plan.fills).toEqual([]);
    expect(ai.calls).toHaveLength(0);
  });

  test("a saved yes under the plain label also ticks a required checkbox", async () => {
    const ai = new FakeAi();
    const saved: Profile = { ...profile, answers: { "i authorize acme to contact my references": "yes" } };
    const plan = await planFields(
      [field({ id: "box", label: "I authorize Acme to contact my references", kind: "checkbox", required: true })],
      job,
      saved,
      ai,
    );
    expect(plan.fills).toEqual([{ id: "box", value: "true" }]);
    expect(plan.question).toBeNull();
  });
});

describe("planFields yes/no choices", () => {
  const consent = field({
    id: "consent",
    label: "Do you consent to a background check?",
    kind: "radio",
    required: true,
    options: ["Yes", "No"],
    optionTokens: ["yes", "no"],
  });

  test.each([
    ["yes/no", ["Yes", "No"]],
    ["agree/disagree", ["Agree", "Disagree"]],
    ["accept/decline", [" I Accept ", "Decline"]],
    ["i agree / i do not agree", ["I agree", "I do not agree"]],
    ["true/false with a placeholder", ["Select...", "TRUE", "false"]],
  ])("a %s select never takes an AI value: a required one asks its label", async (_name, options) => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "consent", value: options[1] ?? "", source: "profile" }] };
    const plan = await planFields([{ ...consent, kind: "select", options }], job, profile, ai);
    expect(plan.fills).toEqual([]);
    expect(plan.question).toBe("Do you consent to a background check?");
    expect(ai.calls).toHaveLength(0);
  });

  test("an optional yes/no radio is left empty without an AI call", async () => {
    const ai = new FakeAi();
    const plan = await planFields([{ ...consent, required: false }], job, profile, ai);
    expect(plan).toEqual({ fills: [], resumeFieldIds: [], question: null, unsupported: [] });
    expect(ai.calls).toHaveLength(0);
  });

  test("a saved answer still fills a yes/no radio", async () => {
    const ai = new FakeAi();
    const saved: Profile = { ...profile, answers: { "do you consent to a background check?": "yes" } };
    const plan = await planFields([consent], job, saved, ai);
    expect(plan.fills).toEqual([{ id: "consent", value: "Yes" }]);
    expect(plan.question).toBeNull();
  });

  test("a choice with a real option beside yes/no still goes to the AI", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "consent", value: "Yes, with notice", source: "profile" }] };
    const plan = await planFields(
      [{ ...consent, options: ["Yes", "No", "Yes, with notice"] }],
      job,
      profile,
      ai,
    );
    expect(ai.calls).toHaveLength(1);
    expect(plan.fills).toEqual([{ id: "consent", value: "Yes, with notice" }]);
  });
});

describe("planFields label hygiene", () => {
  test.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "a page label %j cannot crash planning or match a prototype key",
    async (label) => {
      const ai = new FakeAi();
      const plan = await planFields([field({ id: "x", label, required: true })], job, profile, ai);
      expect(plan.question).toBe(label);
      expect(plan.fills).toEqual([]);
      expect(ai.calls).toHaveLength(1);
    },
  );

  test("prototype-named checkbox and agreement labels do not crash either", async () => {
    const ai = new FakeAi();
    const plan = await planFields(
      [field({ id: "x", label: "__proto__", kind: "checkbox", required: true })],
      job,
      profile,
      ai,
    );
    expect(plan.question).toBe("Do you agree to: __proto__?");
  });

  test.each([
    ["Referrer email", "email"],
    ["Referee's email", "text"],
    ["Emergency contact email", "email"],
  ] as const)("%s is not filled with the candidate's own email", async (label, kind) => {
    const ai = new FakeAi();
    const plan = await planFields([field({ id: "x", label, kind, required: true })], job, profile, ai);
    expect(plan.fills).toEqual([]);
    expect(plan.question).toBe(label);
    expect(ai.calls).toHaveLength(1);
  });

  test.each([
    ["Emergency contact phone", "tel"],
    ["Emergency contact number", "text"],
    ["Referee's mobile", "tel"],
  ] as const)("%s is not filled with the candidate's own phone", async (label, kind) => {
    const ai = new FakeAi();
    const plan = await planFields([field({ id: "x", label, kind, required: true })], job, profile, ai);
    expect(plan.fills).toEqual([]);
    expect(plan.question).toBe(label);
  });

  test.each([
    ["E-mail address", "email", "asha@example.com"],
    ["Your email", "text", "asha@example.com"],
    ["Mobile number", "text", "+91 98765 43210"],
    ["Contact number", "text", "+91 98765 43210"],
    ["Phone *", "tel", "+91 98765 43210"],
  ] as const)("%s is still filled from the profile", async (label, kind, value) => {
    const ai = new FakeAi();
    const plan = await planFields([field({ id: "x", label, kind, required: true })], job, profile, ai);
    expect(plan.fills).toEqual([{ id: "x", value }]);
    expect(ai.calls).toHaveLength(0);
  });
});

describe("planFields agreement checkboxes", () => {
  const agree = field({
    id: "terms",
    label: "I agree to the terms and conditions",
    kind: "checkbox",
    required: true,
  });

  test("a required agreement is never ticked by itself: it becomes a question and skips the AI", async () => {
    const ai = new FakeAi();
    const plan = await planFields([agree], job, profile, ai);
    expect(plan.question).toBe("Do you agree to: I agree to the terms and conditions?");
    expect(plan.fills).toEqual([]);
    expect(ai.calls).toHaveLength(0);
  });

  test("once the user said yes (saved under the question), the box is ticked", async () => {
    const ai = new FakeAi();
    const saved: Profile = {
      ...profile,
      answers: { "do you agree to: i agree to the terms and conditions?": "Yes" },
    };
    const plan = await planFields([agree], job, saved, ai);
    expect(plan.fills).toEqual([{ id: "terms", value: "true" }]);
    expect(plan.question).toBeNull();
  });

  test("a saved no leaves the box unticked and does not ask again", async () => {
    const ai = new FakeAi();
    const saved: Profile = {
      ...profile,
      answers: { "do you agree to: i agree to the terms and conditions?": "No" },
    };
    const plan = await planFields([agree], job, saved, ai);
    expect(plan.fills).toEqual([]);
    expect(plan.question).toBeNull();
  });

  test("an optional agreement is left unticked", async () => {
    const ai = new FakeAi();
    const plan = await planFields([{ ...agree, required: false }], job, profile, ai);
    expect(plan).toEqual({ fills: [], resumeFieldIds: [], question: null, unsupported: [] });
    expect(ai.calls).toHaveLength(0);
  });

  test("a model cannot tick an agreement even if it answers true", async () => {
    const ai = new FakeAi();
    ai.result = { answers: [{ id: "terms", value: "true", source: "generated" }] };
    const plan = await planFields([agree], job, profile, ai);
    expect(plan.fills).toEqual([]);
  });
});
