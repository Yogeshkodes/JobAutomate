import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, parseJson, text, textOrList, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://himalayas.app/docs/remote-jobs-api
// Rules: 20 jobs per page; every apply action must use the job's `applicationLink` (listing_only, D2); credit
// Himalayas; never pass jobs on to other boards. Responses are cached up to 1 h (the minimum interval is 2 h).
const MAX_ROLES = 3;
const MAX_PAGES = 2;
const PAGE_SIZE = 20;

const PageSchema = z.looseObject({
  jobs: z.array(z.unknown()),
  total_count: z.number().nullish(),
  totalCount: z.number().nullish(),
  limit: z.number().nullish(),
});

const JobSchema = z.looseObject({
  title: z.string(),
  companyName: z.string(),
  guid: z.string(),
  applicationLink: z.string().nullish(),
  locationRestrictions: z.array(z.unknown()).nullish(),
  description: z.string().nullish(),
  excerpt: z.string().nullish(),
  pubDate: z.union([z.string(), z.number()]).nullish(),
});

export function himalayasConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://himalayas.app");
  return {
    id: "himalayas",
    label: "Himalayas",
    minIntervalMinutes: 120,
    async fetch(ctx) {
      const roles = ctx.terms.roles.slice(0, MAX_ROLES);
      if (roles.length === 0) return { status: "no_search_terms", listings: [] };
      const gather = new Gatherer();
      for (const role of roles) {
        for (let page = 1; page <= MAX_PAGES; page += 1) {
          const url = new URL(`${base}/jobs/api/search`);
          url.searchParams.set("q", role);
          if (ctx.terms.country !== "") url.searchParams.set("country", ctx.terms.country);
          url.searchParams.set("page", String(page));
          const got = await gather.get(ctx.http, url.toString(), "application/json");
          if (got === "stop") return gather.result();
          if (got === "unchanged") break;
          const body = PageSchema.safeParse(parseJson(got.text));
          if (!body.success) {
            gather.badShape();
            return gather.result();
          }
          for (const item of body.data.jobs) {
            const parsed = JobSchema.safeParse(item);
            if (!parsed.success) continue;
            const job = parsed.data;
            const guid = webUrl(job.guid);
            const company = text(job.companyName);
            const title = text(job.title);
            if (guid === null || company === null || title === null) continue;
            const listing: Listing = {
              source: "himalayas",
              sourceLabel: "Himalayas",
              externalId: guid,
              url: guid,
              applyUrl: applyLink(job.applicationLink),
              company,
              title,
              location: textOrList(job.locationRestrictions),
              remote: true,
              postedAt: toIso(job.pubDate),
              text: cleanDescription(text(job.description) ?? job.excerpt ?? ""),
              applyPolicy: "listing_only",
            };
            gather.add(listing);
          }
          // A null count is the same as no count: page size decides when to stop.
          const total = body.data.total_count ?? body.data.totalCount ?? undefined;
          const size = body.data.limit ?? PAGE_SIZE;
          if (body.data.jobs.length === 0) break;
          if (total !== undefined ? page * size >= total : body.data.jobs.length < size) break;
        }
      }
      return gather.result();
    },
  };
}
