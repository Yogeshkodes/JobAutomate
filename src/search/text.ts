import { MAX_TEXT_CHARS, decodeEntities, htmlToText } from "../intake/fetchPage.js";
import type { JobInput } from "../intake/intake.js";
import type { Listing } from "./types.js";

function remoteWord(remote: boolean | null): string {
  if (remote === null) return "unknown";
  return remote ? "yes" : "no";
}

/** The text triage reads for a found listing: a small header of facts, a blank line, then the description. */
export function listingToJobInput(listing: Listing): JobInput & { kind: "text" } {
  const lines = [
    `Job title: ${listing.title}`,
    `Company: ${listing.company}`,
    `Location: ${listing.location ?? "not stated"}`,
    `Remote: ${remoteWord(listing.remote)}`,
    `Posted: ${listing.postedAt ?? "unknown"}`,
    `Found on: ${listing.sourceLabel} (${listing.url})`,
  ];
  if (listing.applyUrl !== null) lines.push(`Apply link: ${listing.applyUrl}`);
  lines.push("", listing.text);
  return { kind: "text", text: lines.join("\n").slice(0, MAX_TEXT_CHARS), url: listing.url };
}

/**
 * Some APIs (Greenhouse) return HTML that is itself entity-encoded, so the entities are decoded first
 * and the tags that appear are stripped after.
 */
export function cleanDescription(htmlOrText: string): string {
  return htmlToText(decodeEntities(htmlOrText));
}
