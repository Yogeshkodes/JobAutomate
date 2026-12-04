export type FetchFn = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const FETCH_TIMEOUT_MS = 15_000;
/** Longest job text sent to the AI; fetched pages are cut to this, pasted text over it is refused. */
export const MAX_TEXT_CHARS = 50_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string): string {
  // One pass, so "&amp;lt;" becomes "&lt;" and not "<".
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    if (dec !== undefined || hex !== undefined) {
      const code = dec !== undefined ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
      if (code === 0xa0) return " ";
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[String(name).toLowerCase()] ?? match;
  });
}

export function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  // Tags become spaces so words from neighbouring blocks do not glue together.
  const stripped = withoutBlocks.replace(/<[^>]*>/g, " ");
  return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}

/** Fetches a page and returns its readable text. Throws a plain Error on any failure. */
export async function fetchPageText(
  url: string,
  fetchFn: FetchFn,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  // The race also covers fetch functions that ignore the abort signal.
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    const body = await Promise.race([
      (async () => {
        const res = await fetchFn(url, { signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })(),
      timeout,
    ]);
    const text = htmlToText(body);
    if (text === "") throw new Error("the page has no readable text");
    // Pages carry navigation and footers around the post, so cutting the tail is acceptable here.
    return text.slice(0, MAX_TEXT_CHARS);
  } finally {
    clearTimeout(timer);
  }
}
