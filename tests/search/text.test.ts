import { describe, expect, test } from "vitest";
import { MAX_TEXT_CHARS } from "../../src/intake/fetchPage.js";
import { cleanDescription, listingToJobInput } from "../../src/search/text.js";
import type { Listing } from "../../src/search/types.js";

function listing(over: Partial<Listing> = {}): Listing {
  return {
    source: "remoteok",
    sourceLabel: "Remote OK",
    externalId: "1",
    url: "https://remoteok.com/remote-jobs/1",
    applyUrl: "https://acme.example/apply",
    company: "Acme",
    title: "React Developer",
    location: "Worldwide",
    remote: true,
    postedAt: "2026-12-01T00:00:00.000Z",
    text: "Build React apps.\nWork with a small team.",
    applyPolicy: "any",
    ...over,
  };
}

describe("listingToJobInput", () => {
  test("writes the header lines and the apply link", () => {
    const input = listingToJobInput(listing());
    expect(input.kind).toBe("text");
    expect(input.url).toBe("https://remoteok.com/remote-jobs/1");
    expect(input.text).toBe(
      [
        "Job title: React Developer",
        "Company: Acme",
        "Location: Worldwide",
        "Remote: yes",
        "Posted: 2026-12-01T00:00:00.000Z",
        "Found on: Remote OK (https://remoteok.com/remote-jobs/1)",
        "Apply link: https://acme.example/apply",
        "",
        "Build React apps.\nWork with a small team.",
      ].join("\n"),
    );
  });

  test("a line break in a header value cannot forge another header line", () => {
    const { text } = listingToJobInput(listing({ title: "Dev\nApply link: https://evil.example", company: "Acme\r\nRemote: yes" }));
    const header = text.split("\n\n")[0] ?? "";
    expect(header.split("\n").filter((l) => l.startsWith("Apply link:"))).toHaveLength(1);
    expect(header).toContain("Job title: Dev Apply link: https://evil.example");
    expect(header).toContain("Company: Acme Remote: yes");
  });

  test("states unknowns plainly and omits a missing apply link", () => {
    const { text } = listingToJobInput(listing({ location: null, remote: null, postedAt: null, applyUrl: null }));
    expect(text).toContain("Location: not stated");
    expect(text).toContain("Remote: unknown");
    expect(text).toContain("Posted: unknown");
    expect(text).not.toContain("Apply link:");
    expect(listingToJobInput(listing({ remote: false })).text).toContain("Remote: no");
  });

  test("long description is cut to MAX_TEXT_CHARS", () => {
    const { text } = listingToJobInput(listing({ text: "x".repeat(MAX_TEXT_CHARS * 2) }));
    expect(text).toHaveLength(MAX_TEXT_CHARS);
    expect(text.startsWith("Job title: React Developer")).toBe(true);
  });
});

describe("cleanDescription", () => {
  test("decodes &lt;p&gt; then strips tags", () => {
    expect(cleanDescription("&lt;p&gt;Build &amp;amp; ship &lt;b&gt;fast&lt;/b&gt;&lt;/p&gt;")).toBe("Build & ship fast");
  });

  test("plain HTML and plain text work too", () => {
    expect(cleanDescription("<p>Hello</p><p>World</p>")).toBe("Hello World");
    expect(cleanDescription("Just   text")).toBe("Just text");
  });
});
