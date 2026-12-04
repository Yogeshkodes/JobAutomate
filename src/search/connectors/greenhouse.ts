import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Board, Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, idOf, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://developers.greenhouse.io/job-board.html (Job Board API, public, no auth).
// `content=true` adds the description, which comes back as entity-encoded HTML (decoded, then stripped, by cleanDescription).
const JobSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  title: z.string(),
  absolute_url: z.string(),
  updated_at: z.unknown().optional(),
  location: z.unknown().optional(),
  content: z.unknown().optional(),
});

function locationName(location: unknown): string | null {
  if (typeof location !== "object" || location === null) return null;
  return text((location as { name?: unknown }).name);
}

export function greenhouseConnector(board: Board, opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://boards-api.greenhouse.io");
  return {
    id: `greenhouse:${board.id}`,
    label: board.label,
    minIntervalMinutes: 360,
    async fetch(ctx) {
      const gather = new Gatherer();
      const url = `${base}/v1/boards/${encodeURIComponent(board.id)}/jobs?content=true`;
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
        const externalId = idOf(job.id);
        const jobUrl = webUrl(job.absolute_url);
        const title = text(job.title);
        if (externalId === null || jobUrl === null || title === null) continue;
        const location = locationName(job.location);
        const listing: Listing = {
          source: `greenhouse:${board.id}`,
          sourceLabel: board.label,
          externalId,
          url: jobUrl,
          applyUrl: applyLink(jobUrl),
          company: board.label,
          title,
          location,
          remote: location === null ? null : /remote/i.test(location),
          postedAt: toIso(job.updated_at),
          text: cleanDescription(text(job.content) ?? ""),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
