import { z } from "zod";
import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { applyLink, baseOf, Gatherer, idOf, parseJson, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import type { Connector } from "./types.js";

// Source: https://remoteok.com/api (terms are in element 0 of the response: link back to the Remote OK URL and
// name Remote OK as the source). robots.txt allows `*`; `Content-Signal: ai-train=no` (we never train).
const JobSchema = z.looseObject({
  id: z.union([z.string(), z.number()]),
  position: z.string(),
  company: z.string(),
  url: z.string(),
  description: z.string().optional(),
  location: z.string().optional(),
  apply_url: z.string().optional(),
  date: z.string().optional(),
  epoch: z.number().optional(),
});

export function remoteOkConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://remoteok.com");
  return {
    id: "remoteok",
    label: "Remote OK",
    minIntervalMinutes: 360,
    async fetch(ctx) {
      const gather = new Gatherer();
      const got = await gather.get(ctx.http, `${base}/api`, "application/json");
      if (typeof got === "string") return gather.result();
      const json = parseJson(got.text);
      if (!Array.isArray(json)) {
        gather.badShape();
        return gather.result();
      }
      // Element 0 is the legal notice; it has no id or position, so it never passes the job schema.
      for (const item of json) {
        const parsed = JobSchema.safeParse(item);
        if (!parsed.success) continue;
        const job = parsed.data;
        const externalId = idOf(job.id);
        const url = webUrl(job.url);
        const company = text(job.company);
        const title = text(job.position);
        if (externalId === null || url === null || company === null || title === null) continue;
        const listing: Listing = {
          source: "remoteok",
          sourceLabel: "Remote OK",
          externalId,
          url,
          applyUrl: applyLink(job.apply_url),
          company,
          title,
          location: text(job.location),
          remote: true,
          postedAt: toIso(job.date) ?? toIso(job.epoch),
          text: cleanDescription(job.description ?? ""),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
