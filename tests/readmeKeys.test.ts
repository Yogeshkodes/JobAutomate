import fs from "node:fs";
import { describe, expect, test } from "vitest";

const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");

describe("several API keys documentation", () => {
  test("the README explains one or several keys, where they come from, and shared limits", () => {
    const start = readme.indexOf("\n### One key or several\n");
    expect(start).toBeGreaterThanOrEqual(0);
    const body = readme.slice(start, readme.indexOf("\n### ", start + 5));
    for (const needle of [
      "One API key is enough",
      "More Anthropic API keys",
      "up to 10",
      "Everyone who runs this tool enters their own keys",
      "same Anthropic organization share",
      "sk-ant-oat",
    ]) {
      expect(body, needle).toContain(needle);
    }
    // Where to create a key is the section right before.
    expect(readme).toContain("Open the [API keys page]");
  });
});
