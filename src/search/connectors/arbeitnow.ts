import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { baseOf, Gatherer, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://www.arbeitnow.com/blog/job-board-api
// Free, no key. Commercial use needs the author's OK; this is personal use. Europe-heavy, so the location
// filter does the work. Pages 1 and 2 only.
const MAX_PAGES = 2;

const PageSchema = z.looseObject({
  data: z.array(z.unknown()),
  links: z.looseObject({ next: z.string().nullable().optional() }).optional(),
});

const JobSchema = z.looseObject({
  slug: z.string(),
  company_name: z.string(),
  title: z.string(),
  url: z.string(),
  description: z.string().optional(),
  remote: z.boolean().optional(),
  location: z.string().optional(),
  created_at: z.union([z.string(), z.number()]).optional(),
});

export function arbeitnowConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://www.arbeitnow.com");
  return {
    id: "arbeitnow",
    label: "Arbeitnow",
    minIntervalMinutes: 180,
    async fetch(ctx) {
      const gather = new Gatherer();
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const got = await gather.get(ctx.http, `${base}/api/job-board-api?page=${page}`, "application/json");
        if (got === "stop") return gather.result();
        if (got === "unchanged") break;
        const body = PageSchema.safeParse(parseJson(got.text));
        if (!body.success) {
          gather.badShape();
          return gather.result();
        }
        for (const item of body.data.data) {
          const parsed = JobSchema.safeParse(item);
          if (!parsed.success) continue;
          const job = parsed.data;
          const externalId = text(job.slug);
          const url = webUrl(job.url);
          const company = text(job.company_name);
          const title = text(job.title);
          if (externalId === null || url === null || company === null || title === null) continue;
          const listing: Listing = {
            source: "arbeitnow",
            sourceLabel: "Arbeitnow",
            externalId,
            url,
            // The API gives no separate apply link; the listing page is the source URL and triage reads the text.
            applyUrl: null,
            company,
            title,
            location: text(job.location),
            remote: job.remote ?? null,
            postedAt: toIso(job.created_at),
            text: cleanDescription(job.description ?? ""),
            applyPolicy: "any",
          };
          gather.add(listing);
        }
        if (body.data.data.length === 0 || body.data.links?.next === null) break;
      }
      return gather.result();
    },
  };
}
