import { describe, expect, test, vi } from "vitest";
import { IntakeError, normaliseIntake, type FetchFn } from "../../src/intake/intake.js";
import { htmlToText } from "../../src/intake/fetchPage.js";

const failFetch: FetchFn = async () => {
  throw new Error("fetch must not be called");
};

const okPage = (html: string): FetchFn => async () => ({
  ok: true,
  status: 200,
  text: async () => html,
});

describe("input length cap", () => {
  test("pasted text over 50,000 characters is rejected with a friendly message", async () => {
    const err = await normaliseIntake({ text: "a".repeat(50_001) }, failFetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntakeError);
    expect(err).toMatchObject({
      code: "too_long",
      message: "This post is very long. Paste only the job description.",
    });
  });

  test("exactly 50,000 characters is accepted", async () => {
    const input = await normaliseIntake({ text: "a".repeat(50_000) }, failFetch);
    expect(input).toMatchObject({ kind: "text" });
  });

  test("the cap counts the trimmed text", async () => {
    const input = await normaliseIntake({ text: `  ${"a".repeat(50_000)}  ` }, failFetch);
    expect(input).toMatchObject({ kind: "text" });
  });

  test("text extracted from a fetched page is cut to 50,000 characters", async () => {
    const input = await normaliseIntake(
      { text: "https://example.com/careers" },
      okPage(`<p>${"word ".repeat(30_000)}</p>`),
    );
    expect(input.kind).toBe("text");
    if (input.kind === "text") {
      expect(input.text).toHaveLength(50_000);
      expect(input.url).toBe("https://example.com/careers");
    }
  });
});

describe("normaliseIntake", () => {
  test("plain text becomes a text input", async () => {
    expect(await normaliseIntake({ text: "  Hiring React dev, mail hr@x.com " }, failFetch)).toEqual({
      kind: "text",
      text: "Hiring React dev, mail hr@x.com",
      url: null,
    });
  });

  test("a bare LinkedIn URL is rejected without fetching", async () => {
    const fetchFn = vi.fn();
    await expect(
      normaliseIntake({ text: "https://www.linkedin.com/posts/abc" }, fetchFn),
    ).rejects.toMatchObject({ code: "linkedin_url" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test.each(["https://www.linkedin.com./posts/abc", "https://lnkd.in/abc123", "https://www.lnkd.in/abc123"])(
    "LinkedIn variant %s is rejected without fetching",
    async (url) => {
      const fetchFn = vi.fn();
      await expect(normaliseIntake({ text: url }, fetchFn)).rejects.toMatchObject({ code: "linkedin_url" });
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );

  test("a bare LinkedIn URL on the bare domain or a subdomain is rejected", async () => {
    const fetchFn = vi.fn();
    for (const url of ["https://linkedin.com/jobs/1", "http://in.linkedin.com/x", "HTTPS://WWW.LINKEDIN.COM/a"]) {
      await expect(normaliseIntake({ text: ` ${url}\n` }, fetchFn)).rejects.toMatchObject({
        code: "linkedin_url",
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("a look-alike host is not treated as LinkedIn", async () => {
    const input = await normaliseIntake(
      { text: "https://notlinkedin.com/jobs/1" },
      okPage("<p>Role</p>"),
    );
    expect(input).toEqual({ kind: "text", text: "Role", url: "https://notlinkedin.com/jobs/1" });
  });

  test("text that contains a LinkedIn URL plus the post body is accepted as text", async () => {
    const text = "We are hiring a React dev. Apply: https://www.linkedin.com/jobs/view/1 or mail hr@x.com";
    expect(await normaliseIntake({ text }, failFetch)).toEqual({ kind: "text", text, url: null });
  });

  test("a bare non-LinkedIn URL is fetched and reduced to text", async () => {
    const input = await normaliseIntake(
      { text: "https://jobs.example.com/1" },
      async () => ({ ok: true, status: 200, text: async () => "<h1>React Dev</h1><script>x</script>" }),
    );
    expect(input).toEqual({ kind: "text", text: "React Dev", url: "https://jobs.example.com/1" });
  });

  test("the fetch function receives the trimmed URL", async () => {
    const fetchFn = vi.fn(okPage("<p>hi</p>"));
    await normaliseIntake({ text: "  https://jobs.example.com/1 \n" }, fetchFn);
    expect(fetchFn.mock.calls[0]?.[0]).toBe("https://jobs.example.com/1");
  });

  test("fetch failure gives fetch_failed", async () => {
    await expect(
      normaliseIntake({ text: "https://jobs.example.com/1" }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toMatchObject({ code: "fetch_failed" });
  });

  test("a non-ok HTTP status gives fetch_failed", async () => {
    await expect(
      normaliseIntake({ text: "https://jobs.example.com/1" }, async () => ({
        ok: false,
        status: 404,
        text: async () => "not found",
      })),
    ).rejects.toMatchObject({ code: "fetch_failed" });
  });

  test("a page with no readable text gives fetch_failed", async () => {
    await expect(
      normaliseIntake({ text: "https://jobs.example.com/1" }, okPage("<script>app()</script>")),
    ).rejects.toMatchObject({ code: "fetch_failed" });
  });

  test("a fetch that never answers times out as fetch_failed", async () => {
    vi.useFakeTimers();
    try {
      const pending = normaliseIntake(
        { text: "https://jobs.example.com/1" },
        () => new Promise(() => {}),
      );
      const assertion = expect(pending).rejects.toMatchObject({ code: "fetch_failed" });
      await vi.advanceTimersByTimeAsync(15_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("empty input gives empty", async () => {
    await expect(normaliseIntake({}, failFetch)).rejects.toMatchObject({ code: "empty" });
    await expect(normaliseIntake({ text: "   \n " }, failFetch)).rejects.toMatchObject({ code: "empty" });
    await expect(
      normaliseIntake({ image: { mediaType: "image/png", bytes: new Uint8Array() } }, failFetch),
    ).rejects.toMatchObject({ code: "empty" });
  });

  test("image with unsupported type gives unsupported_image", async () => {
    for (const mediaType of ["image/gif", "application/pdf", "text/plain", ""]) {
      await expect(
        normaliseIntake({ image: { mediaType, bytes: new Uint8Array([1, 2, 3]) } }, failFetch),
      ).rejects.toMatchObject({ code: "unsupported_image" });
    }
  });

  test("a supported image becomes a base64 image input", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    for (const mediaType of ["image/png", "image/jpeg", "image/webp"] as const) {
      expect(await normaliseIntake({ image: { mediaType, bytes } }, failFetch)).toEqual({
        kind: "image",
        mediaType,
        base64: Buffer.from(bytes).toString("base64"),
        note: "",
      });
    }
  });

  test("image plus text returns the image with the text as note", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(
      await normaliseIntake({ text: "  see attached ", image: { mediaType: "image/jpeg", bytes } }, failFetch),
    ).toEqual({ kind: "image", mediaType: "image/jpeg", base64: "AQID", note: "see attached" });
  });

  test("a bare URL next to an image is not fetched", async () => {
    const fetchFn = vi.fn();
    const input = await normaliseIntake(
      { text: "https://www.linkedin.com/posts/abc", image: { mediaType: "image/png", bytes: new Uint8Array([1]) } },
      fetchFn,
    );
    expect(input.kind).toBe("image");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("errors are IntakeError with a readable message", async () => {
    const err = await normaliseIntake({ text: "https://linkedin.com/x" }, failFetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IntakeError);
    expect((err as IntakeError).message).toMatch(/text or a screenshot/i);
  });
});

describe("htmlToText", () => {
  test("drops script, style and noscript with their content", () => {
    expect(
      htmlToText("<style>p{}</style><p>Hello</p><noscript>enable js</noscript><script>var a=1;</script>"),
    ).toBe("Hello");
  });

  test("strips tags, keeps words from neighbouring blocks apart, collapses whitespace", () => {
    expect(htmlToText("<h1>React</h1><p>Dev\n\n  role</p>")).toBe("React Dev role");
  });

  test("decodes common entities once", () => {
    expect(htmlToText("<p>R&amp;D &lt;team&gt; &quot;a&quot; it&#39;s&nbsp;ok &#x41; &amp;lt;</p>")).toBe(
      `R&D <team> "a" it's ok A &lt;`,
    );
  });

  test("removes comments", () => {
    expect(htmlToText("a<!-- hidden -->b")).toBe("a b");
  });
});
