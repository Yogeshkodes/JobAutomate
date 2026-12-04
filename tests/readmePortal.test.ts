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

describe("portal documentation (D9)", () => {
  test("the README section starts with the risk, before any how-to", () => {
    const body = section(read("README.md"), "Naukri applications");
    const risk = body.search(/terms of use/i);
    const restricted = body.search(/limit or close an account/i);
    const howTo = body.indexOf("### How it works");
    expect(risk).toBeGreaterThan(0);
    expect(restricted).toBeGreaterThan(0);
    expect(risk).toBeLessThan(howTo);
    expect(restricted).toBeLessThan(howTo);
  });

  test("the README covers turning it on, both modes, the cap, the pacing and the open browser", () => {
    const body = section(read("README.md"), "Naukri applications");
    for (const needle of [
      "### Turn it on",
      "**Assisted** (the default)",
      "**Auto.**",
      "Daily portal cap",
      "Seconds between two portal applications",
      "Keep that Chrome open",
      "Practice mode wins",
      "portal_interrupted",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("the extension README states the risk, the modes, the limits and the open browser", () => {
    const body = section(read("extension/README.md"), "Portal task runner (opt-in)");
    expect(body).toContain("**Risk first.**");
    expect(body.search(/terms of use/i)).toBeLessThan(body.indexOf("Options →"));
    for (const needle of ["### Assisted and auto", "### Cap and pacing", "### The browser must stay open", "off by default"]) {
      expect(body, needle).toContain(needle);
    }
  });
});
