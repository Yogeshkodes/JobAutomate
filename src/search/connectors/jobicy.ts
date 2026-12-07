import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, idOf, parseJson, text, textOrList, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://jobicy.com/jobs-rss-feed (API section)
// Rules: a few passes a day, never more than hourly (minimum interval 60 min plus runner jitter), credit Jobicy;
// free-API apply links stay on Jobicy pages (listing_only, D2). Only explicitly closed jobs count as closed; this
// feed lists open jobs only, so nothing is marked closed here.
const MAX_ROLE_CHARS = 140;
/** Like Himalayas and Workday: the first three roles only, so the tag list stays focused. */
const MAX_ROLES = 3;

const JobSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  url: z.string(),
  jobTitle: z.string(),
  companyName: z.string(),
  jobGeo: z.union([z.string(), z.array(z.unknown())]).nullish(),
  jobDescription: z.string().nullish(),
  jobExcerpt: z.string().nullish(),
  pubDate: z.string().nullish(),
});

export function jobicyConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://jobicy.com");
  return {
    id: "jobicy",
    label: "Jobicy",
    minIntervalMinutes: 60,
    async fetch(ctx) {
      // A comma would split one role into two tags, so it becomes a space.
      const tags = ctx.terms.roles
        .map((role) => role.replace(/,/g, " ").replace(/\s+/g, " ").trim())
        .filter((role) => role !== "" && role.length <= MAX_ROLE_CHARS)
        .slice(0, MAX_ROLES);
      if (tags.length === 0) return { status: "no_search_terms", listings: [] };

      const url = new URL(`${base}/api/jobs`);
      url.searchParams.set("count", "100");
      url.searchParams.set("tag", tags.join(","));
      const gather = new Gatherer();
      const got = await gather.get(ctx.http, url.toString(), "application/json");
      if (typeof got === "string") return gather.result();
      const body = z.looseObject({ jobs: z.array(z.unknown()) }).safeParse(parseJson(got.text));
      if (!body.success) {
        gather.badShape();
        return gather.result();
      }
      for (const item of body.data.jobs) {
        const parsed = JobSchema.safeParse(item);
        if (!parsed.success) continue;
        const job = parsed.data;
        const externalId = idOf(job.id);
        const jobUrl = webUrl(job.url);
        const company = text(job.companyName);
        const title = text(job.jobTitle);
        if (externalId === null || jobUrl === null || company === null || title === null) continue;
        const listing: Listing = {
          source: "jobicy",
          sourceLabel: "Jobicy",
          externalId,
          url: jobUrl,
          applyUrl: applyLink(jobUrl),
          company,
          title,
          location: textOrList(job.jobGeo),
          remote: true,
          postedAt: toIso(job.pubDate),
          text: cleanDescription(text(job.jobDescription) ?? job.jobExcerpt ?? ""),
          applyPolicy: "listing_only",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
