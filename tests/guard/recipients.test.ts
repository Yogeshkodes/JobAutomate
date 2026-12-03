import { describe, expect, test } from "vitest";
import { validRecipients } from "../../src/guard/factCheck.js";
import type { Triage } from "../../src/ai/types.js";

function jobWith(contactEmails: string[], postText: string): Triage {
  return {
    company: "Acme",
    role: "Engineer",
    location: null,
    isRemote: false,
    contactEmails,
    applyUrls: [],
    requirements: [],
    fitScore: 70,
    fitReason: "ok",
    resumeId: null,
    postText,
  };
}

describe("validRecipients", () => {
  test("keeps HR@Acme.com when the post has hr@acme.com, lowercased", () => {
    const job = jobWith(["HR@Acme.com"], "Send your CV to hr@acme.com today");
    expect(validRecipients(job, "")).toEqual(["hr@acme.com"]);
  });

  test("drops jobs@acme.com when the post never mentions it", () => {
    const job = jobWith(["jobs@acme.com", "hr@acme.com"], "Mail hr@acme.com");
    expect(validRecipients(job, "Mail hr@acme.com")).toEqual(["hr@acme.com"]);
  });

  test("returns [] when there are no emails", () => {
    expect(validRecipients(jobWith([], "no contact here"), "no contact here")).toEqual([]);
  });

  test("dedupes repeats, including different casing", () => {
    const job = jobWith(["hr@acme.com", "HR@ACME.COM", "hr@acme.com"], "hr@acme.com");
    expect(validRecipients(job, "hr@acme.com")).toEqual(["hr@acme.com"]);
  });

  test("accepts an address that appears only in the source text", () => {
    const job = jobWith(["hr@acme.com"], "transcribed text without it");
    expect(validRecipients(job, "Original: HR@acme.com")).toEqual(["hr@acme.com"]);
  });

  test("an address is not accepted just because it is part of a longer one", () => {
    const job = jobWith(["hr@acme.com"], "Mail xhr@acme.com or hr@acme.com.au");
    expect(validRecipients(job, "")).toEqual([]);
  });

  test("accepts an address followed by sentence punctuation", () => {
    const job = jobWith(["hr@acme.com"], "Write to hr@acme.com.");
    expect(validRecipients(job, "")).toEqual(["hr@acme.com"]);
  });

  test("drops syntactically invalid addresses even if the text contains them", () => {
    const job = jobWith(["not-an-email", "a@b"], "not-an-email and a@b");
    expect(validRecipients(job, "not-an-email and a@b")).toEqual([]);
  });
});
