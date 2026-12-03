import { describe, expect, test } from "vitest";
import { checkClaims, factCheck } from "../../src/guard/factCheck.js";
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

  test("digits inside the role or company name are not claims, but the same digit elsewhere is", () => {
    const sdeJob: Triage = { ...job, company: "Web3 Labs", role: "SDE 2" };
    const ok = factCheck(
      { ...draft, subject: "Application for SDE 2 at Web3 Labs", body: "I am applying for the SDE 2 role at Web3 Labs." },
      profile,
      sdeJob,
    );
    expect(ok).toEqual({ ok: true, unsupported: [] });

    const bad = factCheck(
      { ...draft, subject: "SDE 2", body: "For the SDE 2 role: I have 2 years of Kubernetes." },
      profile,
      sdeJob,
    );
    expect(bad.unsupported).toContain("2");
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

  test("a number that only appears in the job post is not a fact about the candidate", () => {
    const r = factCheck({ ...draft, body: "I bring 3+ years of experience." }, profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("3");
  });

  test("a factsUsed snippet copied from the job post is unsupported", () => {
    const r = factCheck(
      { ...draft, factsUsed: ["Backend Engineer with 3+ years of experience"] },
      profile,
      job,
    );
    expect(r.ok).toBe(false);
    expect(r.unsupported).toContain("Backend Engineer with 3+ years of experience");
  });

  test("mirroring a post requirement as the candidate's own experience is caught", () => {
    const requirementsPost: Triage = {
      ...job,
      postText: "We need 5+ years of React and Kubernetes. Mail hr@acme.com",
    };
    const r = factCheck(
      {
        ...draft,
        body: "I bring 8+ years of React and hands-on Kubernetes experience.",
        factsUsed: ["8+ years of React"],
      },
      profile,
      requirementsPost,
    );
    expect(r.ok).toBe(false);
    expect(r.unsupported).toEqual(expect.arrayContaining(["8", "8+ years of React"]));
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

  test("scans the subject for emails and links too", () => {
    const r = factCheck(
      { ...draft, subject: "Application - write to asha.rao@gmail.com or see asha.dev/work" },
      profile,
      job,
    );
    expect(r.ok).toBe(false);
    expect(r.unsupported).toEqual(expect.arrayContaining(["asha.rao@gmail.com", "asha.dev/work"]));
  });

  test("a subject with the post's email or a profile link is fine", () => {
    const r = factCheck({ ...draft, subject: "Application to hr@acme.com, code at github.com/asharao" }, profile, job);
    expect(r).toEqual({ ok: true, unsupported: [] });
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

describe("checkClaims", () => {
  test("passes text whose numbers, emails and links come from the profile or the post", () => {
    const text = "I have 5 years of experience. Code: https://github.com/asharao. Mail hr@acme.com.";
    expect(checkClaims(text, profile, job)).toEqual({ ok: true, unsupported: [] });
  });

  test("flags an invented number, email and link", () => {
    const r = checkClaims("7 years, write me at x@evil.com or see evil.io/me", profile, job);
    expect(r.ok).toBe(false);
    expect(r.unsupported).toEqual(expect.arrayContaining(["7", "x@evil.com", "evil.io/me"]));
  });

  test("numbers come from the profile only, not from the post", () => {
    expect(checkClaims("I have 3 years of experience", profile, job).unsupported).toEqual(["3"]);
  });

  test("digits in the role and company names are not claims, but do not excuse other numbers", () => {
    const sde: Triage = { ...job, role: "SDE 2", company: "Web3 Labs" };
    expect(checkClaims("Applying for SDE 2 at Web3 Labs", profile, sde)).toEqual({ ok: true, unsupported: [] });
    expect(checkClaims("Applying for SDE 2 with 2 years of Kubernetes", profile, sde).unsupported).toEqual(["2"]);
  });

  test("factCheck still adds the factsUsed check on top of it", () => {
    const r = factCheck({ ...draft, factsUsed: ["Led a team of ten"] }, profile, job);
    expect(r).toEqual({ ok: false, unsupported: ["Led a team of ten"] });
  });
});
