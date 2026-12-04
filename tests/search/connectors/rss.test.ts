import { describe, expect, test } from "vitest";
import { parseRssItems } from "../../../src/search/connectors/rss.js";

const wrap = (items: string): string =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed &amp; Co</title><description>Channel text</description>${items}</channel></rss>`;

describe("parseRssItems", () => {
  test("CDATA and entities are decoded", () => {
    const xml = wrap(`
      <item>
        <title>Fish &amp; Chips Ltd: Cook</title>
        <link>https://example.test/jobs/1</link>
        <guid isPermaLink="false">job-1</guid>
        <pubDate>Thu, 03 Dec 2026 10:00:00 +0000</pubDate>
        <region>Anywhere &amp; Europe</region>
        <description><![CDATA[<p>Tom &amp; Jerry <b>wanted</b></p>]]></description>
      </item>`);
    expect(parseRssItems(xml)).toEqual([
      {
        title: "Fish & Chips Ltd: Cook",
        link: "https://example.test/jobs/1",
        guid: "job-1",
        pubDate: "Thu, 03 Dec 2026 10:00:00 +0000",
        description: "<p>Tom &amp; Jerry <b>wanted</b></p>",
        region: "Anywhere & Europe",
      },
    ]);
  });

  test("entity-encoded markup in a plain description is decoded exactly once", () => {
    const [item] = parseRssItems(wrap(`<item><title>A: B</title><link>https://example.test/2</link><description>&lt;p&gt;x &amp;amp; y&lt;/p&gt;</description></item>`));
    expect(item?.description).toBe("<p>x &amp; y</p>");
  });

  test("everything outside <item> is ignored", () => {
    const xml = wrap(`
      <item><title>One: Role</title><link>https://example.test/a</link></item>
      <title>Not an item title</title>
      <item><title>Two: Role</title><link>https://example.test/b</link></item>`);
    expect(parseRssItems(xml).map((item) => item.title)).toEqual(["One: Role", "Two: Role"]);
  });

  test("optional parts are null or empty, and the guid falls back to the link", () => {
    const [item] = parseRssItems(wrap(`<item><title>X: Y</title><link>https://example.test/c</link></item>`));
    expect(item).toEqual({
      title: "X: Y",
      link: "https://example.test/c",
      guid: "https://example.test/c",
      pubDate: null,
      description: "",
      region: null,
    });
  });

  test("an item without a title or a link is skipped", () => {
    const xml = wrap(`
      <item><link>https://example.test/no-title</link></item>
      <item><title>No link</title></item>
      <item><title>Ok: Role</title><link>https://example.test/ok</link></item>`);
    expect(parseRssItems(xml).map((item) => item.link)).toEqual(["https://example.test/ok"]);
  });

  test("text that is not a feed gives no items", () => {
    expect(parseRssItems("")).toEqual([]);
    expect(parseRssItems("<html><body>Access denied</body></html>")).toEqual([]);
  });

  test("a tag inside a CDATA description does not leak into the item fields", () => {
    const xml = wrap(`<item><title>A: B</title><link>https://example.test/d</link><description><![CDATA[<title>Fake</title><region>Mars</region>]]></description></item>`);
    const [item] = parseRssItems(xml);
    expect(item?.title).toBe("A: B");
    expect(item?.region).toBeNull();
  });
});
