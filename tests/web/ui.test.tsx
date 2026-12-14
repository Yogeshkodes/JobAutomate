import { describe, expect, test } from "vitest";
import { Banner, Button, Field, Pill, TextInput } from "../../src/web/ui/components.js";
import { renderDocument } from "../../src/web/ui/document.js";
import { Icon } from "../../src/web/ui/icons.js";
import { Shell } from "../../src/web/ui/shell.js";

const render = (node: unknown): string => String(node);

describe("app shell", () => {
  test("shell links only same-origin assets", () => {
    const html = renderDocument(
      <Shell title="Jobs" active="jobs">
        x
      </Shell>,
    );
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('href="/assets/app.css"');
    expect(html).toContain('src="/assets/htmx.min.js"');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).toContain('<meta name="htmx-config"');
    expect(html).toContain("<main");
  });

  test("active nav item is marked", () => {
    const html = renderDocument(
      <Shell title="Jobs" active="jobs">
        x
      </Shell>,
    );
    const links = html.match(/<a [^>]*href="\/(jobs|search|logins|setup)"[^>]*>/g) ?? [];
    expect(links).toHaveLength(4);
    const marked = links.filter((a) => a.includes('aria-current="page"'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain('href="/jobs"');
  });

  test("title escapes", () => {
    const html = renderDocument(<Shell title="<b>x</b>">x</Shell>);
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt; - JobAutomate");
    expect(html).not.toContain("<b>x</b>");
  });

  test("htmx config meta decodes to the exact safe settings", () => {
    const html = renderDocument(<Shell title="Jobs">x</Shell>);
    const raw = /<meta name="htmx-config" content="([^"]*)"/.exec(html)?.[1];
    expect(raw).toBeDefined();
    const decoded = (raw ?? "")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    expect(JSON.parse(decoded)).toEqual({
      allowEval: false,
      includeIndicatorStyles: false,
      selfRequestsOnly: true,
      responseHandling: [
        { code: "204", swap: false },
        { code: "[23]..", swap: true },
        { code: "[45]..", swap: true, error: true, select: "unset" },
        { code: "...", swap: false },
      ],
    });
  });

  test("htmx swaps error answers as-is instead of dropping them", () => {
    const html = renderDocument(<Shell title="Jobs">x</Shell>);
    const raw = /<meta name="htmx-config" content="([^"]*)"/.exec(html)?.[1] ?? "";
    const config = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&amp;/g, "&")) as {
      responseHandling: { code: string; swap: boolean; error?: boolean; select?: string }[];
    };
    // htmx uses the first rule whose code pattern matches the status.
    const rule = (status: number) => config.responseHandling.find((r) => new RegExp(r.code).test(String(status)));
    for (const status of [403, 404, 413, 500, 503]) {
      expect(rule(status), String(status)).toEqual({ code: "[45]..", swap: true, error: true, select: "unset" });
    }
    expect(rule(200)?.swap).toBe(true);
    expect(rule(204)?.swap).toBe(false);
    expect(rule(101)?.swap).toBe(false);
  });

  test("skip link is the first focusable element and targets main", () => {
    const html = renderDocument(<Shell title="Jobs">x</Shell>);
    const body = html.slice(html.indexOf("<body"));
    const firstLink = /<a [^>]*>/.exec(body)?.[0] ?? "";
    expect(firstLink).toContain('href="#main"');
    expect(firstLink).toContain("sr-only");
    expect(firstLink).toContain("focus:not-sr-only");
    expect(body).toContain("Skip to content");
    expect(body).toContain('<main id="main"');
  });

  test("renderDocument refuses async components", () => {
    const Async = async () => <p>late</p>;
    expect(() => renderDocument(<Async />)).toThrow();
  });
});

describe("components", () => {
  test("Banner keeps legacy class", () => {
    expect(render(<Banner tone="error">m</Banner>)).toContain("errbox");
    expect(render(<Banner tone="notice">m</Banner>)).toContain("notice");
    expect(render(<Banner tone="warn">m</Banner>)).toMatch(/class="[^"]*\bwarn\b/);
  });

  test("only error banners are announced; static notice and warn boxes carry no live role", () => {
    expect(render(<Banner tone="error">m</Banner>)).toContain('role="alert"');
    for (const tone of ["notice", "warn"] as const) {
      expect(render(<Banner tone={tone}>m</Banner>)).not.toMatch(/\srole=/);
    }
  });

  test("control placeholders use the full muted colour, not a faded one", () => {
    const html = render(<TextInput name="q" placeholder="x" />);
    expect(html).toContain("placeholder:text-muted");
    expect(html).not.toMatch(/placeholder:text-muted\//);
  });

  test("Field shows error with legacy class", () => {
    const html = render(
      <Field id="email" label="Email" hint="We never share it" error="Email is required">
        <TextInput id="email" name="email" />
      </Field>,
    );
    expect(html).toContain('for="email"');
    expect(html).toContain('class="error');
    expect(html).toContain("Email is required");
    expect(html).toContain('class="hint');
    expect(html.indexOf("<label")).toBeLessThan(html.indexOf("<input"));
    expect(html.indexOf("<input")).toBeLessThan(html.indexOf('class="hint'));
  });

  test("Field wires hint and error to the control for screen readers", () => {
    const html = render(
      <Field id="email" label="Email" hint="We never share it" error="Email is required">
        <TextInput id="email" name="email" />
      </Field>,
    );
    expect(html).toContain('id="email-hint"');
    expect(html).toContain('id="email-error"');
    expect(html).toContain('aria-describedby="email-hint email-error"');
    expect(html).toContain('aria-invalid="true"');

    const plain = render(
      <Field id="n" label="Name">
        <TextInput id="n" name="n" />
      </Field>,
    );
    expect(plain).not.toContain("aria-describedby");
    expect(plain).not.toContain("aria-invalid");

    const hintOnly = render(
      <Field id="n" label="Name" hint="h">
        <TextInput id="n" name="n" />
      </Field>,
    );
    expect(hintOnly).toContain('aria-describedby="n-hint"');
    expect(hintOnly).not.toContain("aria-invalid");
  });

  test("Button passes htmx attributes and defaults to a real button type", () => {
    const html = render(
      <Button variant="danger" hx-post="/x" name="a" value="b">
        Go
      </Button>,
    );
    expect(html).toContain('hx-post="/x"');
    expect(html).toContain('type="submit"');
    expect(html).toContain('name="a"');
  });

  test("Pill escapes its text", () => {
    expect(render(<Pill tone="ok">{"<script>"}</Pill>)).toContain("&lt;script&gt;");
  });

  test("Icon is hidden from screen readers unless labelled", () => {
    const hidden = render(<Icon name="jobs" />);
    expect(hidden).toContain('aria-hidden="true"');
    expect(hidden).not.toMatch(/https?:\/\//);
    const labelled = render(<Icon name="trash" label="Delete" />);
    expect(labelled).toContain('aria-label="Delete"');
    expect(labelled).not.toContain("aria-hidden");
  });
});
