import { describe, expect, test } from "vitest";
import {
  NextTaskSchema,
  PortalActionSchema,
  PortalObservationSchema,
  ReportBodySchema,
} from "../../src/portal/protocol.js";

const FIELD = {
  id: "years_of_experience",
  label: "Years of experience",
  kind: "number",
  required: true,
  options: [],
  optionTokens: [],
  name: null,
};

describe("PortalObservationSchema", () => {
  test.each([
    [{ kind: "apply_button", button: "apply" }],
    [{ kind: "apply_button", button: "company_site", companyUrl: "https://careers.acme.example/apply/1" }],
    [{ kind: "apply_button", button: "applied" }],
    [{ kind: "questions", questions: [FIELD] }],
    [{ kind: "questions", questions: [] }],
    [{ kind: "confirmation" }],
    [{ kind: "confirmation", byUser: true }],
    [{ kind: "login" }],
    [{ kind: "unknown" }],
    [{ kind: "unknown", note: "Something new on the page" }],
  ])("accepts %j", (value) => {
    expect(PortalObservationSchema.safeParse(value).success).toBe(true);
  });

  test("a radio question keeps its options and tokens", () => {
    const radio = {
      ...FIELD,
      id: "notice",
      kind: "radio",
      options: ["Immediately", "15 days"],
      optionTokens: ["immediately", "15-days"],
      name: "notice",
    };
    expect(PortalObservationSchema.safeParse({ kind: "questions", questions: [radio] }).success).toBe(true);
  });

  test.each([
    ["not an object", "apply"],
    ["null", null],
    ["no kind", {}],
    ["unknown kind", { kind: "click_everything" }],
    ["unknown button kind", { kind: "apply_button", button: "easy_apply" }],
    ["button missing", { kind: "apply_button" }],
    ["company url that is javascript:", { kind: "apply_button", button: "company_site", companyUrl: "javascript:alert(1)" }],
    ["company url that is not a url", { kind: "apply_button", button: "company_site", companyUrl: "nope" }],
    ["extra key on a variant", { kind: "login", password: "hunter2" }],
    ["questions that is not a list", { kind: "questions", questions: "all" }],
    ["question with an unsafe id", { kind: "questions", questions: [{ ...FIELD, id: 'x"] , [data-a="' }] }],
    ["question with an uppercase id", { kind: "questions", questions: [{ ...FIELD, id: "Years" }] }],
    ["question with an unknown field kind", { kind: "questions", questions: [{ ...FIELD, kind: "password" }] }],
    ["question missing required", { kind: "questions", questions: [{ ...FIELD, required: undefined }] }],
    ["question with an extra key", { kind: "questions", questions: [{ ...FIELD, value: "secret" }] }],
    ["too many questions", { kind: "questions", questions: Array.from({ length: 61 }, () => FIELD) }],
    ["label over 500 characters", { kind: "questions", questions: [{ ...FIELD, label: "x".repeat(501) }] }],
    ["confirmation byUser not a boolean", { kind: "confirmation", byUser: "yes" }],
    ["note over 500 characters", { kind: "unknown", note: "n".repeat(501) }],
  ])("rejects %s", (_name, value) => {
    expect(PortalObservationSchema.safeParse(value).success).toBe(false);
  });
});

describe("PortalActionSchema", () => {
  test.each([
    [{ type: "click_apply" }],
    [{ type: "answer", fields: [{ id: "years_of_experience", value: "6" }] }],
    [{ type: "answer", fields: [] }],
    [{ type: "answer", fields: [{ id: "notice", value: "Immediately" }], awaitUser: true }],
    [{ type: "submit" }],
    [{ type: "stop", reason: "needs_input" }],
    [{ type: "done" }],
  ])("accepts %j", (value) => {
    expect(PortalActionSchema.safeParse(value).success).toBe(true);
  });

  test.each([
    ["unknown type", { type: "navigate", url: "https://evil.example" }],
    ["stop without a reason", { type: "stop" }],
    ["stop with an empty reason", { type: "stop", reason: "" }],
    ["answer without fields", { type: "answer" }],
    ["answer field with an unsafe id", { type: "answer", fields: [{ id: "a b", value: "x" }] }],
    ["answer field without a value", { type: "answer", fields: [{ id: "a" }] }],
    ["answer value that is not a string", { type: "answer", fields: [{ id: "a", value: 5 }] }],
    ["answer value over 5000 characters", { type: "answer", fields: [{ id: "a", value: "x".repeat(5001) }] }],
    ["too many answer fields", { type: "answer", fields: Array.from({ length: 61 }, () => ({ id: "a", value: "x" })) }],
    ["extra key", { type: "submit", force: true }],
  ])("rejects %s", (_name, value) => {
    expect(PortalActionSchema.safeParse(value).success).toBe(false);
  });
});

const LEASE = "0123456789abcdef0123456789abcdef";

describe("ReportBodySchema", () => {
  test("accepts a task id, a lease id and an observation", () => {
    expect(
      ReportBodySchema.safeParse({ taskId: 4, leaseId: LEASE, observation: { kind: "login" } }).success,
    ).toBe(true);
  });

  test.each([
    ["no lease id", { taskId: 4, observation: { kind: "login" } }],
    ["an empty lease id", { taskId: 4, leaseId: "", observation: { kind: "login" } }],
    ["a lease id that is not a string", { taskId: 4, leaseId: 7, observation: { kind: "login" } }],
    ["a lease id over 100 characters", { taskId: 4, leaseId: "a".repeat(101), observation: { kind: "login" } }],
    ["a string task id", { taskId: "4", leaseId: LEASE, observation: { kind: "login" } }],
    ["a negative task id", { taskId: -1, leaseId: LEASE, observation: { kind: "login" } }],
    ["a fractional task id", { taskId: 1.5, leaseId: LEASE, observation: { kind: "login" } }],
    ["no observation", { taskId: 4, leaseId: LEASE }],
    ["a bad observation", { taskId: 4, leaseId: LEASE, observation: { kind: "x" } }],
    ["an extra key", { taskId: 4, leaseId: LEASE, observation: { kind: "login" }, force: true }],
  ])("rejects %s", (_name, value) => {
    expect(ReportBodySchema.safeParse(value).success).toBe(false);
  });
});

describe("NextTaskSchema", () => {
  const next = { taskId: 4, url: "https://www.naukri.com/job-listings-1", mode: "auto", step: "start", leaseId: LEASE };

  test("carries the lease id", () => {
    expect(NextTaskSchema.safeParse(next).success).toBe(true);
  });

  test("rejects a response without a lease id", () => {
    const { leaseId: _leaseId, ...without } = next;
    expect(NextTaskSchema.safeParse(without).success).toBe(false);
  });
});
