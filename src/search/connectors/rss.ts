import { decodeEntities } from "../../intake/fetchPage.js";

export type RssItem = {
  title: string;
  link: string;
  guid: string;
  pubDate: string | null;
  description: string;
  region: string | null;
};

const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const MASK = /\u0000(\d+)\u0000/;

/** Reads one tag of an item. CDATA stays literal, everything else has its entities decoded once. */
function tagValue(block: string, tag: string, cdata: string[]): string | null {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(block);
  if (!match) return null;
  const parts = (match[1] ?? "").split(new RegExp(MASK.source));
  const value = parts.map((part, index) => (index % 2 === 1 ? (cdata[Number(part)] ?? "") : decodeEntities(part))).join("");
  return value.trim();
}

/**
 * The items of an RSS 2.0 feed. Only text inside `<item>` is read. An item without a title or a link is skipped;
 * the guid falls back to the link. Descriptions are returned as written (HTML stays HTML).
 */
export function parseRssItems(xml: string): RssItem[] {
  const cdata: string[] = [];
  // CDATA is masked first so markup inside a description cannot be mistaken for the item's own tags.
  const masked = xml.replace(CDATA, (_all, body: string) => `\u0000${cdata.push(body) - 1}\u0000`);
  const items: RssItem[] = [];
  for (const match of masked.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/g)) {
    const block = match[1] ?? "";
    const title = tagValue(block, "title", cdata);
    const link = tagValue(block, "link", cdata);
    if (!title || !link) continue;
    items.push({
      title,
      link,
      guid: tagValue(block, "guid", cdata) || link,
      pubDate: tagValue(block, "pubDate", cdata) || null,
      description: tagValue(block, "description", cdata) ?? "",
      region: tagValue(block, "region", cdata) || null,
    });
  }
  return items;
}
