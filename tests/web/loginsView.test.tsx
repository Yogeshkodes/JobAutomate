import { describe, expect, test } from "vitest";
import { renderLogins, renderReveal } from "../../src/web/views.js";

describe("logins views", () => {
  test("reveal page is not cached and shows the password only once", () => {
    const html = renderReveal({ host: "careers.acme.com", username: "me@acme.test", password: "p<w>" });
    expect(html.split("p&lt;w&gt;")).toHaveLength(2);
    expect(html).not.toContain("p<w>");
    expect(html).toContain("careers.acme.com");
    expect(html).toContain("This page is not saved by your browser.");
    expect(html).toContain('aria-current="page"');
    expect(html).not.toContain('class="legacy"');
    expect(html).not.toContain("<script>");
  });

  test("the logins table escapes hosts and posts each reveal as a form", () => {
    const html = renderLogins({
      logins: [{ host: "a<b>.com", username: "u&v", createdAt: "2026-12-01" }],
      vaultFile: "D:\\data\\vault.json",
      vaultKeyFile: "D:\\data\\vault.key",
    });
    expect(html).toContain("a&lt;b&gt;.com");
    expect(html).toContain("u&amp;v");
    expect(html).toMatch(/<form method="post" action="\/logins\/reveal">/);
    expect(html).toContain('name="host" value="a&lt;b&gt;.com"');
    expect(html).toContain("Reveal");
    expect(html).not.toContain('class="legacy"');
    // The button column's header is named for screen readers only.
    expect(html).toMatch(/<th[^>]*><span class="sr-only">Actions<\/span><\/th>/);
    expect(html).not.toMatch(/<th[^>]*><\/th>/);
  });

  test("empty state and error banner keep their text and legacy class", () => {
    const html = renderLogins({ logins: [], vaultFile: "v", vaultKeyFile: "k", error: "No login is saved for that site." });
    expect(html).toContain("No logins saved yet.");
    expect(html).toMatch(/class="errbox[^"]*"/);
    expect(html).toContain("No login is saved for that site.");
  });
});
