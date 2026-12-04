import { MAX_TEXT_CHARS, fetchPageText, htmlToText, type FetchFn } from "./fetchPage.js";

export { htmlToText };
export type { FetchFn };

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export type JobInput =
  | { kind: "text"; text: string; url: string | null }
  | { kind: "image"; mediaType: ImageMediaType; base64: string; note: string };

export type IntakeErrorCode = "linkedin_url" | "empty" | "fetch_failed" | "unsupported_image" | "too_long";

export class IntakeError extends Error {
  readonly code: IntakeErrorCode;

  constructor(code: IntakeErrorCode, message: string) {
    super(message);
    this.name = "IntakeError";
    this.code = code;
  }
}

const IMAGE_TYPES: readonly ImageMediaType[] = ["image/png", "image/jpeg", "image/webp"];

function asImageType(mediaType: string): ImageMediaType | null {
  const normalised = mediaType.trim().toLowerCase();
  return IMAGE_TYPES.find((t) => t === normalised) ?? null;
}

/** A "bare URL" is trimmed text that is a single http(s) token. Returns the parsed URL or null. */
function parseBareUrl(text: string): URL | null {
  if (!/^https?:\/\/\S+$/i.test(text)) return null;
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

export function isLinkedIn(url: URL): boolean {
  // A trailing dot is a valid FQDN form that still resolves to LinkedIn; lnkd.in is LinkedIn's shortener.
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return host === "linkedin.com" || host.endsWith(".linkedin.com") || host === "lnkd.in" || host.endsWith(".lnkd.in");
}

export async function normaliseIntake(
  raw: { text?: string; image?: { mediaType: string; bytes: Uint8Array } },
  fetchFn: FetchFn,
): Promise<JobInput> {
  const text = (raw.text ?? "").trim();

  if (text.length > MAX_TEXT_CHARS) {
    throw new IntakeError("too_long", "This post is very long. Paste only the job description.");
  }

  if (raw.image) {
    const mediaType = asImageType(raw.image.mediaType);
    if (!mediaType) {
      throw new IntakeError(
        "unsupported_image",
        "That image type is not supported. Use a PNG, JPEG or WebP screenshot.",
      );
    }
    if (raw.image.bytes.length === 0) {
      throw new IntakeError("empty", "The screenshot is empty. Attach the image again.");
    }
    return {
      kind: "image",
      mediaType,
      base64: Buffer.from(raw.image.bytes).toString("base64"),
      note: text,
    };
  }

  if (text === "") {
    throw new IntakeError("empty", "Nothing to read. Paste the job post text or attach a screenshot.");
  }

  const bareUrl = parseBareUrl(text);
  if (!bareUrl) return { kind: "text", text, url: null };

  if (isLinkedIn(bareUrl)) {
    throw new IntakeError(
      "linkedin_url",
      "LinkedIn links cannot be read. Send the post text or a screenshot instead.",
    );
  }

  try {
    return { kind: "text", text: await fetchPageText(text, fetchFn), url: text };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new IntakeError(
      "fetch_failed",
      `Could not read that page (${reason}). Send the job post text or a screenshot instead.`,
    );
  }
}
