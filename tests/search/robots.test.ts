import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { contentSignals, crawlDelaySeconds, parseRobots, robotsAllows } from "../../src/search/robots.js";

const robotsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "sites", "search-robots");
const fixture = (name: string) => fs.readFileSync(path.join(robotsDir, `${name}.txt`), "utf8");

const AGENT = "JobAutomate";

describe("robots matching", () => {
  test("longest match wins and Allow wins a tie", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /jobs", "Allow: /jobs/public", "Disallow: /same", "Allow: /same"].join("\n"),
    );
    expect(robotsAllows(rules, AGENT, "/jobs/private")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/jobs/public/1")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/same")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/other")).toBe(true);
  });

  test("* and $ patterns", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /*.json$", "Disallow: /tmp*/cache", "Allow: /tmp-public/cache"].join("\n"),
    );
    expect(robotsAllows(rules, AGENT, "/data.json")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/data.json?x=1")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/data.jsonl")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/tmp-a/cache")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/tmp-public/cache")).toBe(true);
  });

  test("the query string takes part in matching", () => {
    const rules = parseRobots(["User-agent: *", "Disallow: /*?secret="].join("\n"));
    expect(robotsAllows(rules, AGENT, "/jobs?secret=1")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/jobs?public=1")).toBe(true);
  });

  test("the JobAutomate group beats *", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /", "", "User-agent: jobautomate", "Disallow: /private"].join("\n"),
    );
    expect(robotsAllows(rules, AGENT, "/jobs")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/private/x")).toBe(false);
    expect(robotsAllows(rules, "OtherBot", "/jobs")).toBe(false);
  });

  test("the full user agent string selects the same group as the product token", () => {
    const rules = parseRobots(["User-agent: JobAutomate", "Disallow: /no"].join("\n"));
    expect(robotsAllows(rules, "JobAutomate/0.1.0 (self-hosted personal job search; respects robots.txt)", "/no")).toBe(false);
  });

  test("consecutive User-agent lines share one group", () => {
    const rules = parseRobots(["User-agent: a", "User-agent: JobAutomate", "Disallow: /x"].join("\n"));
    expect(robotsAllows(rules, AGENT, "/x")).toBe(false);
    expect(robotsAllows(rules, "a", "/x")).toBe(false);
  });

  test("an empty Disallow allows everything, and no matching group allows everything", () => {
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow:"), AGENT, "/anything")).toBe(true);
    expect(robotsAllows(parseRobots("User-agent: other\nDisallow: /"), AGENT, "/anything")).toBe(true);
    expect(robotsAllows(parseRobots(""), AGENT, "/anything")).toBe(true);
  });

  test("comments, CRLF line endings, a BOM and odd casing are tolerated", () => {
    const rules = parseRobots("﻿USER-AGENT: *  # everyone\r\nDISALLOW: /nope # secret\r\n");
    expect(robotsAllows(rules, AGENT, "/nope/a")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/ok")).toBe(true);
  });
});

describe("hostile patterns", () => {
  test("many * segments against a long non-matching path finish at once", () => {
    const hostile = `/${"a*".repeat(30)}b`;
    const rules = parseRobots(`User-agent: *\nDisallow: ${hostile}\nDisallow: ${hostile}$`);
    const started = performance.now();
    expect(robotsAllows(rules, AGENT, `/${"a".repeat(60_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("a pattern of only stars matches everything, with or without $", () => {
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow: ***"), AGENT, "/x/y?z=1")).toBe(false);
    expect(robotsAllows(parseRobots("User-agent: *\nDisallow: /*$"), AGENT, "/x/y?z=1")).toBe(false);
  });

  test("wildcard matching keeps its meaning: segments in order, prefix without $, end with $", () => {
    const rules = parseRobots(
      ["User-agent: *", "Disallow: /a*b*c", "Disallow: /*x$", "Disallow: /exact$", "Disallow: /lit$eral"].join("\n"),
    );
    expect(robotsAllows(rules, AGENT, "/a-b-c")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/a-b-c-tail")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/a-c-b")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/ab")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/pathx")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/pathxy")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/exact")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/exactly")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/lit$eral/more")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/literal")).toBe(true);
  });

  test("the end anchor needs the last segment to sit at the very end, after earlier segments", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /a*ab$");
    expect(robotsAllows(rules, AGENT, "/aab")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/ab")).toBe(true);
    expect(robotsAllows(rules, AGENT, "/aabx")).toBe(true);
  });
});

describe("robots Crawl-delay and Content-Signal", () => {
  test("Crawl-delay and Content-Signal are read for our group", () => {
    const rules = parseRobots(
      [
        "User-agent: *",
        "Crawl-delay: 10",
        "Content-Signal: ai-input=yes",
        "",
        "User-agent: JobAutomate",
        "Crawl-delay: 5",
        "Content-Signal: ai-train=no, ai-input=no, search=yes",
      ].join("\n"),
    );
    expect(crawlDelaySeconds(rules, AGENT)).toBe(5);
    expect(contentSignals(rules, AGENT)).toEqual({ "ai-train": "no", "ai-input": "no", search: "yes" });
    expect(crawlDelaySeconds(rules, "OtherBot")).toBe(10);
    expect(contentSignals(rules, "OtherBot")).toEqual({ "ai-input": "yes" });
  });

  test("no Crawl-delay gives null and no Content-Signal gives an empty object", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /x");
    expect(crawlDelaySeconds(rules, AGENT)).toBeNull();
    expect(contentSignals(rules, AGENT)).toEqual({});
  });

  test("an invalid Crawl-delay is ignored", () => {
    expect(crawlDelaySeconds(parseRobots("User-agent: *\nCrawl-delay: soon"), AGENT)).toBeNull();
    expect(crawlDelaySeconds(parseRobots("User-agent: *\nCrawl-delay: -3"), AGENT)).toBeNull();
  });

  test("a Crawl-delay that is not a finite number is ignored", () => {
    for (const value of ["Infinity", "-Infinity", "1e999", "NaN"]) {
      expect(crawlDelaySeconds(parseRobots(`User-agent: *\nCrawl-delay: ${value}`), AGENT)).toBeNull();
    }
  });
});

describe("live-shaped robots.txt samples", () => {
  test("remotive.txt blocks /api/remote-jobs", () => {
    const rules = parseRobots(fixture("remotive"));
    expect(robotsAllows(rules, AGENT, "/api/remote-jobs?limit=100")).toBe(false);
    expect(robotsAllows(rules, AGENT, "/remote-jobs")).toBe(true);
  });

  test("remoteok.txt allows /api for us and refuses AI training only", () => {
    const rules = parseRobots(fixture("remoteok"));
    expect(robotsAllows(rules, AGENT, "/api")).toBe(true);
    expect(contentSignals(rules, AGENT)["ai-train"]).toBe("no");
    expect(contentSignals(rules, AGENT)["ai-input"]).toBeUndefined();
  });

  test("lever.txt gives crawl delay 1", () => {
    const rules = parseRobots(fixture("lever"));
    expect(crawlDelaySeconds(rules, AGENT)).toBe(1);
    expect(robotsAllows(rules, AGENT, "/v0/postings/acme?mode=json")).toBe(true);
  });
});
