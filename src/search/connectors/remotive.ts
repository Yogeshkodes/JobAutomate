import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { baseOf, Gatherer, idOf, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://github.com/remotive-com/remote-jobs-api
// Rules: at most 4 calls a day, more than 2 a minute is blocked, link back to the job URL and name Remotive.
// robots.txt has `Disallow: /api/*` for all agents, so the HTTP client answers `blocked robots` and this source
// stays idle (owner default). The connector never works around that.
const JobSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  url: z.string(),
  title: z.string(),
  company_name: z.string(),
  candidate_required_location: z.string().optional(),
  publication_date: z.string().optional(),
  description: z.string().optional(),
});

export function remotiveConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://remotive.com");
  return {
    id: "remotive",
    label: "Remotive",
    minIntervalMinutes: 360,
    async fetch(ctx) {
      const gather = new Gatherer();
      const got = await gather.get(ctx.http, `${base}/api/remote-jobs?limit=100`, "application/json");
      if (typeof got === "string") return gather.result();
      const json = z.looseObject({ jobs: z.array(z.unknown()) }).safeParse(parseJson(got.text));
      if (!json.success) {
        gather.badShape();
        return gather.result();
      }
      for (const item of json.data.jobs) {
        const parsed = JobSchema.safeParse(item);
        if (!parsed.success) continue;
        const job = parsed.data;
        const externalId = idOf(job.id);
        const url = webUrl(job.url);
        const company = text(job.company_name);
        const title = text(job.title);
        if (externalId === null || url === null || company === null || title === null) continue;
        const listing: Listing = {
          source: "remotive",
          sourceLabel: "Remotive",
          externalId,
          url,
          // The API gives no separate apply link; the listing page is the source URL and triage reads the text.
          applyUrl: null,
          company,
          title,
          location: text(job.candidate_required_location),
          remote: true,
          postedAt: toIso(job.publication_date),
          text: cleanDescription(job.description ?? ""),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
