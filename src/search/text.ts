import { MAX_TEXT_CHARS, decodeEntities, htmlToText } from "../intake/fetchPage.js";
import type { JobInput } from "../intake/intake.js";
import type { Listing } from "./types.js";

function remoteWord(remote: boolean | null): string {
  if (remote === null) return "unknown";
  return remote ? "yes" : "no";
}

/** Header values come from the source; a line break in one could forge another header line. */
function oneLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

/** The text triage reads for a found listing: a small header of facts, a blank line, then the description. */
export function listingToJobInput(listing: Listing): JobInput & { kind: "text" } {
  const lines = [
    `Job title: ${oneLine(listing.title)}`,
    `Company: ${oneLine(listing.company)}`,
    `Location: ${listing.location === null ? "not stated" : oneLine(listing.location)}`,
    `Remote: ${remoteWord(listing.remote)}`,
    `Posted: ${listing.postedAt === null ? "unknown" : oneLine(listing.postedAt)}`,
    `Found on: ${oneLine(listing.sourceLabel)} (${oneLine(listing.url)})`,
  ];
  if (listing.applyUrl !== null) lines.push(`Apply link: ${oneLine(listing.applyUrl)}`);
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
