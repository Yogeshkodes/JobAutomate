import { cleanDescription } from "../text.js";
import type { Listing } from "../types.js";
import { baseOf, Gatherer, text, toIso, webUrl, type ConnectorOptions } from "./common.js";
import { parseRssItems } from "./rss.js";
import type { Connector } from "./types.js";

// Source: https://weworkremotely.com/remote-jobs.rss (open to use with credit to We Work Remotely).
// An automated fetch got HTTP 403 during research: a 403 is recorded as `blocked` by the HTTP client and is
// never retried with another user agent.
export function weWorkRemotelyConnector(opts?: ConnectorOptions): Connector {
  const base = baseOf(opts, "https://weworkremotely.com");
  return {
    id: "weworkremotely",
    label: "We Work Remotely",
    minIntervalMinutes: 60,
    async fetch(ctx) {
      const gather = new Gatherer();
      const got = await gather.get(ctx.http, `${base}/remote-jobs.rss`, "application/rss+xml, application/xml;q=0.9, */*;q=0.5");
      if (typeof got === "string") return gather.result();
      if (!/<rss[\s>]|<channel[\s>]/i.test(got.text)) {
        gather.badShape();
        return gather.result();
      }
      for (const item of parseRssItems(got.text)) {
        // Titles read "Company: Role"; the first ": " separates them, so a role may contain a colon.
        const split = item.title.indexOf(": ");
        const company = split > 0 ? text(item.title.slice(0, split)) : null;
        const title = split > 0 ? text(item.title.slice(split + 2)) : null;
        const url = webUrl(item.link);
        if (company === null || title === null || url === null) continue;
        const listing: Listing = {
          source: "weworkremotely",
          sourceLabel: "We Work Remotely",
          externalId: item.guid,
          url,
          applyUrl: null,
          company,
          title,
          location: item.region,
          remote: true,
          postedAt: toIso(item.pubDate),
          text: cleanDescription(item.description),
          applyPolicy: "any",
        };
        gather.add(listing);
      }
      return gather.result();
    },
  };
}
