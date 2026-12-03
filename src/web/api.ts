import { timingSafeEqual } from "node:crypto";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { MAX_TEXT_CHARS } from "../intake/fetchPage.js";
import type { JobInput } from "../intake/intake.js";
import { processJob, type PipelineDeps } from "../pipeline/processJob.js";

export const INTAKE_PATH = "/api/intake";

/** Combined JSON body cap. Each text field is still limited to MAX_TEXT_CHARS on its own. */
export const MAX_INTAKE_BODY_BYTES = 120 * 1024;
export const INTAKE_RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;

const MAX_URL_CHARS = 2000;
const MAX_TITLE_CHARS = 500;

// Chrome extension ids are 32 letters from a to p. Only these origins get CORS headers.
const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;

const HttpUrl = z
  .string()
  .max(MAX_URL_CHARS)
  .refine((value) => {
    if (value === "") return true;
    try {
      const { protocol } = new URL(value);
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "Must be an http(s) URL or empty");

const IntakeBodySchema = z.object({
  url: HttpUrl,
  title: z.string().max(MAX_TITLE_CHARS),
  text: z.string().max(MAX_TEXT_CHARS),
  selection: z.string().max(MAX_TEXT_CHARS).optional(),
});

function tokensMatch(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  // timingSafeEqual needs equal lengths; the token length is not a secret (always 64 hex characters).
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerOf(header: string | undefined): string | null {
  const match = header === undefined ? null : /^Bearer (\S+)$/i.exec(header);
  return match?.[1] ?? null;
}

/** The page text the user is looking at: the selection when there is one, else the whole page. */
function buildSourceText(body: z.infer<typeof IntakeBodySchema>): string {
  const selection = body.selection?.trim() ?? "";
  const content = selection !== "" ? selection : body.text.trim();
  if (content === "") return "";
  const header = [
    body.title.trim() !== "" ? `Page title: ${body.title.trim()}` : "",
    body.url !== "" ? `Source: ${body.url}` : "",
  ].filter((line) => line !== "");
  return header.length > 0 ? `${header.join("\n")}\n\n${content}` : content;
}

/**
 * Mounts POST and OPTIONS /api/intake for the browser extension.
 * The caller's Host guard runs first and the CSRF guard skips this path: here the Origin must be an
 * extension and the bearer token must match, which is a stronger check than the same-site rule.
 */
export function mountIntakeApi(app: Hono, deps: PipelineDeps): void {
  const windows = new Map<string, { start: number; count: number }>();

  function cors(c: Context): void {
    const origin = c.req.header("origin");
    if (origin !== undefined && EXTENSION_ORIGIN.test(origin)) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
  }

  const refuse = (c: Context, status: 401 | 403 | 413 | 415) => {
    cors(c);
    c.header("Cache-Control", "no-store");
    return c.body(null, status);
  };

  const originGuard: MiddlewareHandler = async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !EXTENSION_ORIGIN.test(origin)) return refuse(c, 403);
    await next();
  };

  app.options(INTAKE_PATH, (c) => {
    const origin = c.req.header("origin");
    if (origin === undefined || !EXTENSION_ORIGIN.test(origin)) return c.body(null, 403);
    cors(c);
    c.header("Access-Control-Allow-Methods", "POST");
    c.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
    c.header("Access-Control-Max-Age", "600");
    return c.body(null, 204);
  });

  const authenticate: MiddlewareHandler = async (c, next) => {
    const expected = deps.getSecrets()?.extensionToken;
    const presented = bearerOf(c.req.header("authorization"));
    if (expected === undefined || presented === null || !tokensMatch(presented, expected)) {
      return refuse(c, 401);
    }
    await next();
  };

  // Only requests with a valid token count, so a stranger guessing tokens cannot lock the owner out.
  const rateLimit: MiddlewareHandler = async (c, next) => {
    const key = bearerOf(c.req.header("authorization")) ?? "";
    const now = deps.now().getTime();
    const current = windows.get(key);
    const window = current && now - current.start < RATE_WINDOW_MS ? current : { start: now, count: 0 };
    window.count += 1;
    windows.set(key, window);
    if (window.count > INTAKE_RATE_LIMIT) {
      cors(c);
      c.header("Retry-After", String(Math.max(1, Math.ceil((window.start + RATE_WINDOW_MS - now) / 1000))));
      return c.body(null, 429);
    }
    await next();
  };

  const limitBody = bodyLimit({ maxSize: MAX_INTAKE_BODY_BYTES, onError: (c) => refuse(c, 413) });

  app.post(INTAKE_PATH, originGuard, authenticate, rateLimit, limitBody, async (c) => {
    cors(c);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) {
      return refuse(c, 415);
    }

    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "The body is not valid JSON." }, 400);
    }
    const parsed = IntakeBodySchema.safeParse(raw);
    if (!parsed.success) {
      const tooLong = parsed.error.issues.some(
        (i) => i.code === "too_big" && (i.path[0] === "text" || i.path[0] === "selection"),
      );
      if (tooLong) return refuse(c, 413);
      return c.json({ error: "The request does not match the expected shape." }, 400);
    }

    const sourceText = buildSourceText(parsed.data);
    if (sourceText === "") return c.json({ error: "There is no page text to read." }, 400);

    // Built directly (not through normaliseIntake): the text is what the user was looking at, so a
    // body that is only a URL must never be treated as a link to fetch. LinkedIn pages are safe the
    // same way: nothing here ever fetches.
    const input: JobInput = { kind: "text", text: sourceText, url: parsed.data.url === "" ? null : parsed.data.url };
    const job = deps.repo.insertJob({
      sourceKind: input.url ? "url" : "text",
      sourceText,
      sourceUrl: input.url,
    });
    // The pipeline continues in the queue after the 202. A rejection (for example the app shutting
    // down) must not become an unhandled rejection; only the error class is logged, never the text.
    processJob(job.id, input, deps).catch((err: unknown) => {
      console.error(`Extension intake processing failed (${err instanceof Error ? err.name : typeof err}).`);
    });
    return c.json({ jobId: job.id, path: `/jobs/${job.id}` }, 202);
  });
}
