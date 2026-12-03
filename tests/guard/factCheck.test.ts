import { describe, expect, test } from "vitest";
import { factCheck } from "../../src/guard/factCheck.js";
import type { EmailDraft, Triage } from "../../src/ai/types.js";
import { emptyProfile, type Profile } from "../../src/profile/schema.js";

const profile: Profile = {
  ...emptyProfile(),
  fullName: "Asha Rao",
  email: "asha@example.com",
  phone: "+91 98765 43210",
  links: { github: "https://github.com/asharao" },
  summary: "Backend engineer with 5 years of experience building APIs.",
  skills: ["TypeScript", "PostgreSQL"],
  experience: [
    {
      company: "Globex",
      title: "Software Engineer",
      start: "2019",
      end: "2024",
      highlights: ["Cut API latency by 40%"],
    },
  ],
  answers: { "expected ctc": "12,00,000 per year" },
};

const job: Triage = {
  company: "Acme",
  role: "Backend Engineer",
  location: null,
  isRemote: true,
  contactEmails: ["hr@acme.com"],
  applyUrls: [],
  requirements: [],
  fitScore: 80,
  fitReason: "good",
  resumeId: null,
  postText: "Acme is hiring a Backend Engineer with 3+ years of experience. Mail hr@acme.com. See https://acme.com/jobs",
};

const draft: EmailDraft = {
  subject: "Backend Engineer application",
  body: "Hello,\n\nI have 5 years of experience building APIs. My GitHub is https://github.com/asharao.\n\nAsha Rao\n+91 98765 43210",
  factsUsed: ["Backend engineer with 5 years of experience"],
  unknownQuestion: null,
};

describe("factCheck", () => {
  test("passes when every number and fact comes from the profile", () => {
    expect(factCheck(draft, profile, job)).toEqual({ ok: true, unsupported: [] });
  });

  test("digits in resume ids and file names do not support invented numbers", () => {
    const withResume: Profile = {
      ...profile,
      resumes: [{ id: "7f3a2b", label: "Backend 2", fileName: "cv-9.pdf" }],
    };
    const r = factCheck({ ...draft, body: "I led 7 teams and shipped 9 products." }, withResume, job);
    expect(r.unsupported).toEqual(expect.arrayContaining(["7", "9"]));
  });

  test("flags a scheme-less link that is not in profile or post", () => {
    const r = factCheck({ ...draft, body: "See linkedin.com/in/fake or www.fake.dev for more." }, profile, job);
    expect(r.unsupported).toEqual(expect.arrayContaining(["linkedin.com/in/fake", "www.fake.dev"]));
  });

  test("an email or link must match whole, not as part of a longer one", () => {
    const r = factCheck(
      { ...draft, body: "Reach me at sha@example.com or github.com/asha." },
      profile,
      job,
    );
    expect(r.unsupported).toEqual(expect.arrayContaining(["sha@example.com", "github.com/asha"]));
  });

  test("http links with an undotted host or a query string are still checked", () => {
    const r = factCheck(
      { ...draft, body: "Try http://localhost/x or https://acme.com/jobs?ref=fake today" },
      profile,
      job,
    );
    expect(r.unsupported).toEqual(
      expect.arrayContaining(["http://localhost/x", "https://acme.com/jobs?ref=fake"]),
    );
  });

  test("a profile link written without its scheme is still supported", () => {
    expect(factCheck({ ...draft, body: "Code: github.com/asharao" }, profile, job).ok).toBe(true);
  });

  test("flags a CTC figure that is not in the profile", () => {
    const r = factCheck({ ...draft, body: "My expected CTC is 18 LPA." }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("18");
  });

  test("flags a factsUsed snippet that is not in the profile", () => {
    const r = factCheck({ ...draft, factsUsed: ["Led a team of ten engineers"] }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("Led a team of ten engineers");
  });

  test("allows numbers that appear in the job post (e.g. '3+ years' asked)", () => {
    const r = factCheck({ ...draft, body: "I note you ask for 3+ years of experience." }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
  });

  test("flags an email address not in profile or post", () => {
    const r = factCheck({ ...draft, body: "Reach me at asha.rao@gmail.com." }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("asha.rao@gmail.com");
  });

  test("allows an email address that is in the post or the profile", () => {
    const r = factCheck({ ...draft, body: "Writing to hr@acme.com from asha@example.com." }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
  });

  test("flags a URL that is not in profile or post", () => {
    const r = factCheck({ ...draft, body: "Portfolio: https://asha.dev/work" }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("https://asha.dev/work");
  });

  test("allows a URL from the post even with trailing punctuation", () => {
    const r = factCheck({ ...draft, body: "I saw https://acme.com/jobs." }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
  });

  test("numbers match across thousands separators", () => {
    const r = factCheck({ ...draft, body: "My expected CTC is 1200000." }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
    const r2 = factCheck({ ...draft, body: "My expected CTC is 12,00,000." }, profile, job);
    expect(r2).toEqual({ ok: true, unsupported: [] });
  });

  test("a number must match a whole token, not part of another number", () => {
    const r = factCheck({ ...draft, body: "I have 1 year of experience." }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("1");
  });

  test("checks numbers in the subject too", () => {
    const r = factCheck({ ...draft, subject: "Application: 99 years experience" }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("99");
  });

  test("factsUsed matching ignores case and extra whitespace", () => {
    const r = factCheck({ ...draft, factsUsed: ["BACKEND   engineer with 5 years"] }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
  });

  test("each unsupported item is reported once", () => {
    const r = factCheck({ ...draft, body: "18 and 18 and 18." }, profile, job);
    expect(r.unsupported.filter((u) => u === "18")).toHaveLength(1);
  });
});
