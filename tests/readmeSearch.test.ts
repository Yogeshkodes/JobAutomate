import fs from "node:fs";
import { describe, expect, test } from "vitest";

const read = (file: string): string => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The text of one `##` section, up to the next `##` heading. */
function section(doc: string, heading: string): string {
  const start = doc.indexOf(`\n## ${heading}\n`);
  expect(start, `missing section "${heading}"`).toBeGreaterThanOrEqual(0);
  const rest = doc.slice(start + 1);
  const next = rest.indexOf("\n## ", 3);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("auto search documentation", () => {
  test("the README auto search section covers", () => {
    const body = section(read("README.md"), "Auto search");
    for (const needle of [
      "off by default",
      "LinkedIn is never searched",
      "### Sources",
      "### Companies",
      "### Web search costs",
      "USD 10 per 1,000 searches",
      "### Turn it on",
      "/search",
      "Practice mode and the daily caps apply to found jobs",
      "### Telegram digest",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("the subsections come in the order the brief sets", () => {
    const body = section(read("README.md"), "Auto search");
    const order = ["off by default", "### Sources", "### Companies", "### Web search costs", "### Turn it on", "### Safety", "### Telegram digest"];
    const positions = order.map((needle) => body.indexOf(needle));
    for (const [i, pos] of positions.entries()) expect(pos, order[i]).toBeGreaterThanOrEqual(0);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});
