import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Board, Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://github.com/lever/postings-api (public Postings API, no auth).
// Rules: an `eu:` board id is a site on Lever's EU instance (api.eu.lever.co); robots.txt asks for `Crawl-delay: 1`,
// which the per-host gap of the HTTP client already exceeds.
const EU_PREFIX = "eu:";

const PostingSchema = z.looseObject({
  id: z.string().min(1),
  text: z.string(),
  hostedUrl: z.string(),
  applyUrl: z.unknown().optional(),
  categories: z.unknown().optional(),
  workplaceType: z.unknown().optional(),
  createdAt: z.unknown().optional(),
  descriptionPlain: z.unknown().optional(),
  description: z.unknown().optional(),
  lists: z.unknown().optional(),
  additionalPlain: z.unknown().optional(),
  additional: z.unknown().optional(),
});

function categoryLocation(categories: unknown): string | null {
  if (typeof categories !== "object" || categories === null) return null;
  return text((categories as { location?: unknown }).location);
}

function listText(lists: unknown): string[] {
  if (!Array.isArray(lists)) return [];
  const parts: string[] = [];
  for (const entry of lists) {
    if (typeof entry !== "object" || entry === null) continue;
    const { text: heading, content } = entry as { text?: unknown; content?: unknown };
    const head = text(heading);
    const body = text(content);
    if (head !== null) parts.push(head);
    if (body !== null) parts.push(cleanDescription(body));
  }
  return parts;
}

/** Lever gives plain text and HTML for each part; the plain one wins, the HTML is the fallback. */
function part(plain: unknown, html: unknown): string | null {
  const direct = text(plain);
  if (direct !== null) return direct;
  const markup = text(html);
  return markup === null ? null : cleanDescription(markup);
}

export function leverConnector(board: Board, opts?: ConnectorOptions): Connector {
  const eu = board.id.startsWith(EU_PREFIX);
  const site = eu ? board.id.slice(EU_PREFIX.length) : board.id;
  const base = baseOf(opts, eu ? "https://api.eu.lever.co" : "https://api.lever.co");
  return {
    id: `lever:${board.id}`,
    label: board.label,
    minIntervalMinutes: 360,
    async fetch(ctx) {
      const gather = new Gatherer();
      const url = `${base}/v0/postings/${encodeURIComponent(site)}?mode=json`;
      const got = await gather.get(ctx.http, url, "application/json");
      if (typeof got === "string") return gather.result();
      const body = z.array(z.unknown()).safeParse(parseJson(got.text));
      if (!body.success) {
        gather.badShape();
        return gather.result();
      }
      for (const item of body.data) {
        const parsed = PostingSchema.safeParse(item);
        if (!parsed.success) continue;
        const posting = parsed.data;
        const jobUrl = webUrl(posting.hostedUrl);
        const title = text(posting.text);
        if (jobUrl === null || title === null) continue;
        const workplace = text(posting.workplaceType);
        const description = [
          part(posting.descriptionPlain, posting.description),
          ...listText(posting.lists),
          part(posting.additionalPlain, posting.additional),
        ].filter((piece): piece is string => piece !== null);
        const listing: Listing = {
          source: `lever:${board.id}`,
          sourceLabel: board.label,
          externalId: posting.id,
          url: jobUrl,
          applyUrl: applyLink(posting.applyUrl),
          company: board.label,
          title,
          location: categoryLocation(posting.categories),
          remote: workplace === null ? null : workplace.toLowerCase() === "remote",
          postedAt: toIso(posting.createdAt),
          text: description.join("\n\n"),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
