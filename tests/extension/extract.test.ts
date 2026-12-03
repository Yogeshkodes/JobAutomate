import { describe, expect, it } from "vitest";
import { MAX_TEXT, MAX_TITLE, collapseWhitespace, extractPage } from "../../extension/lib/extract.js";

const base = { selection: "", bodyText: "Body", title: "Title", url: "https://example.com/job/1" };

describe("collapseWhitespace", () => {
  it("collapses runs of spaces, tabs and non-breaking spaces", () => {
    expect(collapseWhitespace("  Hello \t  world  again  ")).toBe("Hello world again");
  });

  it("keeps paragraph breaks but never more than one blank line", () => {
    expect(collapseWhitespace("one\r\n\r\n\r\n\r\n  two  \nthree")).toBe("one\n\ntwo\nthree");
  });

  it("returns an empty string for non-strings", () => {
    expect(collapseWhitespace(undefined)).toBe("");
    expect(collapseWhitespace(null)).toBe("");
    expect(collapseWhitespace(42)).toBe("");
  });
});

describe("extractPage", () => {
  it("returns url, title and the collapsed page text", () => {
    const out = extractPage({ ...base, bodyText: "  Senior   Engineer \n\n\n\n Berlin " });
    expect(out).toEqual({
      url: "https://example.com/job/1",
      title: "Title",
      text: "Senior Engineer\n\nBerlin",
    });
    expect("selection" in out).toBe(false);
  });

  it("includes the selection when there is one", () => {
    const out = extractPage({ ...base, selection: "  the   chosen part " });
    expect(out.selection).toBe("the chosen part");
    expect(out.text).toBe("Body");
  });

  it("uses the selection as text when there is no page text (context menu)", () => {
    const out = extractPage({ ...base, bodyText: "", selection: "only this" });
    expect(out.text).toBe("only this");
    expect(out.selection).toBe("only this");
  });

  it("omits a blank selection", () => {
    const out = extractPage({ ...base, selection: " \n\t " });
    expect("selection" in out).toBe(false);
  });

  it("caps text and selection at 50,000 characters and the title at 500", () => {
    const out = extractPage({
      url: base.url,
      title: "t".repeat(MAX_TITLE + 100),
      bodyText: "a".repeat(MAX_TEXT + 1000),
      selection: "b".repeat(MAX_TEXT + 1000),
    });
    expect(MAX_TEXT).toBe(50_000);
    expect(MAX_TITLE).toBe(500);
    expect(out.text).toHaveLength(MAX_TEXT);
    expect(out.selection).toHaveLength(MAX_TEXT);
    expect(out.title).toHaveLength(MAX_TITLE);
  });

  it("collapses whitespace before capping, so blanks do not eat the budget", () => {
    const body = `${" ".repeat(60_000)}${"x".repeat(100)}`;
    expect(extractPage({ ...base, bodyText: body }).text).toBe("x".repeat(100));
  });

  it("never cuts a surrogate pair in half at the cap", () => {
    const body = `${"a".repeat(MAX_TEXT - 1)}😀tail`;
    const out = extractPage({ ...base, bodyText: body });
    expect(out.text).toBe("a".repeat(MAX_TEXT - 1));
    expect(JSON.parse(JSON.stringify(out.text))).toBe(out.text);
  });

  it("puts the title on a single line", () => {
    expect(extractPage({ ...base, title: " Job \n at\tACME " }).title).toBe("Job at ACME");
  });

  it("copes with missing or non-string fields", () => {
    const out = extractPage({} as never);
    expect(out).toEqual({ url: "", title: "", text: "" });
  });
});

describe("extractPage url cap", () => {
  it("drops a url longer than the server accepts instead of failing the send", async () => {
    const { extractPage, MAX_URL } = await import("../../extension/lib/extract.js");
    const long = `https://example.com/job?${"a".repeat(MAX_URL)}`;
    expect(extractPage({ bodyText: "post", url: long }).url).toBe("");
    expect(extractPage({ bodyText: "post", url: "https://example.com/job" }).url).toBe("https://example.com/job");
  });
});
