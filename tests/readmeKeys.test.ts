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

describe("subscription mode documentation", () => {
  test("the README explains how to use a Claude subscription", () => {
    const start = readme.indexOf("\n### Use your Claude subscription\n");
    expect(start).toBeGreaterThanOrEqual(0);
    const next = readme.indexOf("\n### ", start + 5);
    const body = readme.slice(start, next === -1 ? undefined : next);
    for (const needle of [
      "Install Claude Code",
      "run `claude` once and log in",
      "same limits as your own Claude use",
      "When the subscription limit is reached, use the API keys",
      "spends API credit",
      "third-party products may not offer claude.ai login",
      "runs your own installed `claude`",
      "Check Claude Code",
      "logged in with an API key",
      "The check uses the command path that is saved, so press **Save** first if you changed it",
    ]) {
      expect(body, needle).toContain(needle);
    }
  });

  test("the README says exactly what is switched off for app calls, and what is not", () => {
    const start = readme.indexOf("\n### Use your Claude subscription\n");
    const next = readme.indexOf("\n### ", start + 5);
    const body = readme.slice(start, next === -1 ? undefined : next);
    for (const needle of [
      "CLAUDE.md files and auto memory",
      "all MCP servers (your own and the claude.ai connectors)",
      "skills and plugins from your claude.ai account",
      "your output style",
      "safe mode",
      "never attaches a file",
      "refuse reading files outside the app's folder",
      "What the app cannot switch off",
      "managed settings",
    ]) {
      expect(body, needle).toContain(needle);
    }
    expect(body).not.toContain("Your own hooks and MCP servers are switched off");
  });
});
