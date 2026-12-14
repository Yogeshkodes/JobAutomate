import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/settings.js";
import { emptyProfile } from "../../src/profile/schema.js";
import { formFromStored } from "../../src/web/setupForm.js";
import { renderSetup, type SetupView } from "../../src/web/views.js";

const RUNNING = "The Claude Code check is still running. Reload this page in a minute to see its result.";

function view(over: Partial<SetupView> = {}): SetupView {
  return {
    form: formFromStored(null, null, DEFAULT_SETTINGS),
    errors: {},
    hasApiKey: false,
    extraKeyCount: 0,
    hasAnyApiKey: false,
    subscriptionTokenCount: 0,
    claudeCheck: null,
    hasAppPassword: false,
    hasBotToken: false,
    pairingCode: "PAIR-123",
    paired: false,
    hasExtensionToken: false,
    resumes: emptyProfile().resumes,
    ...over,
  };
}

/** The opening tag of the Check Claude Code button. */
function checkButton(html: string): string {
  const tag = /<button[^>]*form="claude-check-form"[^>]*>/.exec(html)?.[0];
  expect(tag).toBeDefined();
  return tag ?? "";
}

/** The status panel the htmx check swaps, from its opening tag to its closing div. */
function statusPanel(html: string): string {
  const panel = /<div[^>]*id="claude-check-status"[^>]*>[\s\S]*?<\/div>/.exec(html)?.[0];
  expect(panel).toBeDefined();
  return panel ?? "";
}

describe("setup page Claude Code check", () => {
  test("check button works without js", () => {
    const html = renderSetup(view());
    expect(checkButton(html)).toContain('type="submit"');
    expect(html).toMatch(/<form id="claude-check-form" method="post" action="\/setup\/check-claude-code"><\/form>/);
    // The check form sits outside the main form, so the button is not tied to it by nesting.
    const main = /<form method="post" action="\/setup"[^>]*>[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";
    expect(main).not.toContain('id="claude-check-form"');
  });

  test("check button is htmx-enhanced", () => {
    const button = checkButton(renderSetup(view()));
    expect(button).toContain('hx-post="/setup/check-claude-code"');
    expect(button).toContain('hx-target="#claude-check-status"');
    expect(button).toContain('hx-select="#claude-check-panel"');
    expect(button).toContain('hx-swap="innerHTML"');
  });

  test("the swap keeps a stable live region and replaces only the inner panel", () => {
    const html = renderSetup(view());
    expect(html).toMatch(
      /<div id="claude-check-status" role="status" aria-live="polite"[^>]*>\s*<div id="claude-check-panel"/,
    );
    expect(html.match(/id="claude-check-panel"/g)).toHaveLength(1);
  });

  test("the status panel exists before the first check", () => {
    const panel = statusPanel(renderSetup(view()));
    expect(panel).toContain("Claude Code has not been checked yet.");
    expect(panel).toMatch(/class="hint[\s"]/);
  });

  test("the status panel shows a working check", () => {
    const panel = statusPanel(renderSetup(view({ claudeCheck: { ok: true, message: "Claude Code 2.1.300 works." } })));
    expect(panel).toContain("Claude Code 2.1.300 works.");
    expect(panel).toMatch(/<p class="hint[\s"]/);
  });

  test("the status panel shows a failed check as a warning", () => {
    const panel = statusPanel(renderSetup(view({ claudeCheck: { ok: false, message: "Claude Code was <not> found." } })));
    expect(panel).toMatch(/<p class="warn[\s"][^>]*>Claude Code was &lt;not&gt; found\.<\/p>/);
  });

  test("the status panel says when the check is still running", () => {
    const html = renderSetup(view({ checkRunning: true }));
    expect(statusPanel(html)).toContain(RUNNING);
    // Shown once: in the panel only, not also in a page notice.
    expect(html.split(RUNNING)).toHaveLength(2);
    // Saved and running together (after a save): "Saved." is the notice, the running line stays in the panel.
    const saved = renderSetup(view({ notice: "Saved.", checkRunning: true }));
    expect(statusPanel(saved)).toContain(RUNNING);
    expect(saved.split(RUNNING)).toHaveLength(2);
    expect(saved).toContain("Saved.");
  });

  test("there is exactly one status panel", () => {
    const html = renderSetup(view({ claudeCheck: { ok: true, message: "ok" } }));
    expect(html.match(/id="claude-check-status"/g)).toHaveLength(1);
  });
});

describe("setup page layout", () => {
  test("is a Midnight shell page with Setup active, not a legacy page", () => {
    const html = renderSetup(view());
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).not.toContain('class="legacy"');
    expect(html).toMatch(/<a href="\/setup"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(html).not.toMatch(/\son[a-z]+=/);
  });

  test("every section is a card with its old legend as the title", () => {
    const html = renderSetup(view());
    for (const title of [
      "How should the app reach Claude?",
      "Accounts",
      "Telegram",
      "Browser extension",
      "Profile",
      "Education",
      "Experience",
      "Common answers",
      "Settings",
      "Portal applications",
      "Resumes",
    ]) {
      expect(html).toMatch(new RegExp(`<h2[^>]*>${title.replace("?", "\\?")}</h2>`));
    }
  });

  test("the Save button stays inside the main form", () => {
    const html = renderSetup(view());
    const main = /<form method="post" action="\/setup"[^>]*>[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";
    expect(main).toMatch(/<button[^>]*type="submit"[^>]*>(?:(?!<\/button>)[\s\S])*Save<\/button>/);
  });

  test("other buttons keep their form links and the resume forms keep their targets", () => {
    const html = renderSetup(
      view({ hasExtensionToken: true, resumes: [{ id: "r 1", label: "General", fileName: "cv.pdf" }] }),
    );
    expect(html).toMatch(/<button[^>]*form="unpair-form"/);
    expect(html).toMatch(/<button[^>]*form="extension-form"/);
    expect(html).toContain('<form id="unpair-form" method="post" action="/telegram/unpair"></form>');
    expect(html).toContain('<form id="extension-form" method="post" action="/extension/regenerate"></form>');
    expect(html).toContain('action="/resumes/r%201/delete"');
    expect(html).toContain('<span class="sr-only">Actions</span>');
    expect(html).not.toMatch(/<th[^>]*><\/th>/);
    expect(html).toMatch(/<form method="post" action="\/resumes" enctype="multipart\/form-data"/);
  });

  test("every input and textarea has a label or aria-label", () => {
    const html = renderSetup(view());
    const ids = new Set([...html.matchAll(/<label[^>]*for="([^"]+)"/g)].map((m) => m[1]));
    for (const tag of html.match(/<(?:input|textarea|select)\b[^>]*>/g) ?? []) {
      if (/type="(?:hidden|radio|checkbox)"/.test(tag)) continue; // wrapped by their label
      const id = /\sid="([^"]+)"/.exec(tag)?.[1];
      const labelled = /aria-label="/.test(tag) || (id !== undefined && ids.has(id));
      expect(labelled, tag).toBe(true);
    }
  });
});
