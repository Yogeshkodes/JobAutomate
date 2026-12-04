import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Board, Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, idOf, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://developers.ashbyhq.com/docs/public-job-posting-api (public Job Postings API, no auth).
// Rules: jobs with `isListed: false` are not public and are skipped; a job without `id` is identified by its `jobUrl`.
const JobSchema = z.looseObject({
  title: z.string(),
  jobUrl: z.string(),
  id: z.unknown().optional(),
  location: z.unknown().optional(),
  isRemote: z.unknown().optional(),
  isListed: z.unknown().optional(),
  publishedAt: z.unknown().optional(),
  applyUrl: z.unknown().optional(),
  descriptionPlain: z.unknown().optional(),
  descriptionHtml: z.unknown().optional(),
});

export function ashbyConnector(board: Board, opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://api.ashbyhq.com");
  return {
    id: `ashby:${board.id}`,
    label: board.label,
    minIntervalMinutes: 360,
    async fetch(ctx) {
      const gather = new Gatherer();
      const url = `${base}/posting-api/job-board/${encodeURIComponent(board.id)}`;
      const got = await gather.get(ctx.http, url, "application/json");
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
        if (job.isListed === false) continue;
        const jobUrl = webUrl(job.jobUrl);
        const title = text(job.title);
        if (jobUrl === null || title === null) continue;
        const plain = text(job.descriptionPlain);
        const html = text(job.descriptionHtml);
        const listing: Listing = {
          source: `ashby:${board.id}`,
          sourceLabel: board.label,
          externalId: idOf(job.id) ?? jobUrl,
          url: jobUrl,
          applyUrl: applyLink(job.applyUrl) ?? applyLink(jobUrl),
          company: board.label,
          title,
          location: text(job.location),
          remote: typeof job.isRemote === "boolean" ? job.isRemote : null,
          postedAt: toIso(job.publishedAt),
          text: plain ?? (html === null ? "" : cleanDescription(html)),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
