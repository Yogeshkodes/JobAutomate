import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { MAX_TEXT_CHARS } from "../intake/fetchPage.js";
import type { JobInput } from "../intake/intake.js";
import { processJob, type PipelineDeps } from "../pipeline/processJob.js";
import { createExtensionGuards, EXTENSION_RATE_LIMIT, type ExtensionGuards } from "./extensionGuards.js";

export const INTAKE_PATH = "/api/intake";

/** Combined JSON body cap. Each text field is still limited to MAX_TEXT_CHARS on its own. */
export const MAX_INTAKE_BODY_BYTES = 120 * 1024;
export const INTAKE_RATE_LIMIT = EXTENSION_RATE_LIMIT;

const MAX_URL_CHARS = 2000;
const MAX_TITLE_CHARS = 500;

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
 * The checks (Origin, token, rate limit, CORS) live in `extensionGuards.ts` and are shared with the
 * portal routes; pass one `guards` object to both so they share one rate limit.
 */
export function mountIntakeApi(
  app: Hono,
  deps: PipelineDeps,
  guards: ExtensionGuards = createExtensionGuards(deps),
): void {
  const { cors, refuse, originGuard, authenticate, rateLimit } = guards;

  app.options(INTAKE_PATH, guards.preflight("POST"));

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
