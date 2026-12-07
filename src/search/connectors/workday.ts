import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Board, Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, parseJson, text, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: none. Workday's career-site JSON ("CXS") is undocumented and may change without notice (D1), so every
// response is read with loose schemas and any mismatch gives the source status `unexpected_shape` instead of a crash.
//   list:   POST https://{host}/wday/cxs/{tenant}/{site}/jobs  {"appliedFacets":{},"limit":20,"offset":N,"searchText":q}
//   detail: GET  https://{host}/wday/cxs/{tenant}/{site}{externalPath}
// A board id is `{host}/{tenant}/{site}` (checked by BOARD_ID_PATTERNS in ../types.ts).
const PAGE_SIZE = 20;
const MAX_PAGES_PER_ROLE = 2;
/** Each role is a full listing run (up to 2 pages plus detail pages); more than three would swamp a company's site. */
const MAX_ROLES = 3;
const DAY_MS = 86_400_000;

const ListSchema = z.looseObject({ jobPostings: z.array(z.unknown()) });
const PostingSchema = z.looseObject({
  title: z.string(),
  externalPath: z.string(),
  locationsText: z.unknown().optional(),
  postedOn: z.unknown().optional(),
});
const DetailSchema = z.looseObject({
  jobPostingInfo: z.looseObject({
    jobDescription: z.unknown().optional(),
    location: z.unknown().optional(),
    externalUrl: z.unknown().optional(),
    remoteType: z.unknown().optional(),
  }),
});

/** The path is appended to the board's own URL, so it must stay a plain path: no query, fragment, backslash or `..`. */
function safePath(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  // Checked on both forms, so a percent-encoded "..", "?" or "#" can't slip through.
  return [path, decoded].every((p) => p.startsWith("/") && !p.startsWith("//") && !/[?#\\\s]|(?:^|\/)\.\.?(?:\/|$)/.test(p));
}

function vagueLocation(location: string | null): boolean {
  return location !== null && /^\s*(?:\d+|multiple|several|many)\s+locations?\s*$/i.test(location);
}

/** "Posted Today", "Posted Yesterday", "Posted 3 Days Ago", "Posted 30+ Days Ago"; anything else is unknown. */
function postedAt(raw: unknown, now: Date): string | null {
  const value = text(raw)?.toLowerCase();
  if (value === undefined || value === null) return null;
  if (/\btoday\b/.test(value)) return now.toISOString();
  if (/\byesterday\b/.test(value)) return new Date(now.getTime() - DAY_MS).toISOString();
  const days = /(\d{1,4})\+?\s*days?\s*ago/.exec(value);
  return days?.[1] === undefined ? null : new Date(now.getTime() - Number(days[1]) * DAY_MS).toISOString();
}

export function workdayConnector(board: Board, opts?: ConnectorOptions): Connector {
  const [host, tenant, site, ...rest] = board.id.split("/");
  const valid = host !== undefined && tenant !== undefined && site !== undefined && rest.length === 0;
  const source = `workday:${board.id}` as const;
  return {
    id: source,
    label: board.label,
    minIntervalMinutes: 720,
    async fetch(ctx) {
      if (!valid) return { status: "error", listings: [], detail: "bad_board" };
      const roles = ctx.terms.roles.map((role) => role.trim()).filter((role) => role !== "").slice(0, MAX_ROLES);
      if (roles.length === 0) return { status: "no_search_terms", listings: [] };

      const origin = baseOf(opts, `https://${host}`);
      const api = `${origin}/wday/cxs/${tenant}/${site}`;
      const gather = new Gatherer();
      const seen = new Set<string>();

      for (const role of roles) {
        for (let page = 0; page < MAX_PAGES_PER_ROLE; page += 1) {
          const body = { appliedFacets: {}, limit: PAGE_SIZE, offset: page * PAGE_SIZE, searchText: role };
          const got = await gather.post(ctx.http, `${api}/jobs`, body);
          if (got === "stop") return gather.result();
          if (got === "unchanged") break;
          const list = ListSchema.safeParse(parseJson(got.text));
          if (!list.success) {
            gather.badShape();
            return gather.result();
          }

          for (const item of list.data.jobPostings) {
            const posting = PostingSchema.safeParse(item);
            if (!posting.success) continue;
            const path = posting.data.externalPath;
            const title = text(posting.data.title);
            if (title === null || !safePath(path) || seen.has(path)) continue;
            seen.add(path);

            const fallbackUrl = `${origin}/${site}${path}`;
            const listing: Listing = {
              source,
              sourceLabel: board.label,
              externalId: path,
              url: fallbackUrl,
              applyUrl: applyLink(fallbackUrl),
              company: board.label,
              title,
              location: text(posting.data.locationsText),
              remote: null,
              postedAt: postedAt(posting.data.postedOn, ctx.now),
              text: "",
              applyPolicy: "any",
            };
            // "2 Locations" or "Multiple Locations" names no place; judging it as a location would drop the job unseen.
            const keepProbe = vagueLocation(listing.location) ? { ...listing, location: null } : listing;
            if (ctx.keep && !ctx.keep(keepProbe)) {
              gather.add(listing);
              continue;
            }

            // Only new listings get here, so a conditional GET gains nothing, and a 304 left over from a run
            // that never recorded this listing would hide it for good. It is always read in full.
            const detailGot = await gather.get(ctx.http, `${api}${path}`, "application/json", { conditional: false });
            if (detailGot === "stop") return gather.result();
            if (detailGot === "unchanged") {
              gather.add(listing);
              continue;
            }
            const detail = DetailSchema.safeParse(parseJson(detailGot.text));
            if (!detail.success) {
              gather.badShape();
              return gather.result();
            }
            const info = detail.data.jobPostingInfo;
            const detailUrl = webUrl(info.externalUrl);
            const remoteType = text(info.remoteType);
            const description = text(info.jobDescription);
            gather.add({
              ...listing,
              url: detailUrl ?? fallbackUrl,
              applyUrl: applyLink(detailUrl ?? fallbackUrl),
              location: text(info.location) ?? listing.location,
              remote: remoteType === null ? null : /^remote/i.test(remoteType),
              text: description === null ? "" : cleanDescription(description),
            });
          }
          if (list.data.jobPostings.length < PAGE_SIZE) break;
        }
      }
      return gather.result();
    },
  };
}
