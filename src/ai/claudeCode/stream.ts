import type { ClaudeCodeErrorCategory } from "./errors.js";

const AUTH_CATEGORIES = new Set(["authentication_failed", "oauth_org_not_allowed"]);
// A short burst of 429s is retried by the CLI and usually clears; only this many in a row is a limit.
const RATE_LIMIT_RETRIES_FOR_LIMIT = 3;
// No bare "limit reached": other messages use it too (for example "Context limit reached").
const LIMIT_TEXT = /usage limit|5-hour limit|weekly limit|session limit/i;
// Fields of an api_retry event that are not message text.
const RETRY_EVENT_FIELDS = new Set(["type", "subtype", "error", "session_id", "uuid"]);
const AUTH_TEXT = /not logged in|please run \/login|invalid api key/i;
// To confirm in the owner's live test: the CLI's text for a model id it does not accept.
const MODEL_TEXT = /issue with the selected model|model[^\n]{0,80}(?:not found|not_found_error|does not exist|may not exist)|invalid model/i;
const WEB_TOOLS = new Set(["WebSearch", "WebFetch"]);
const URL_PATTERN = /https?:\/\/[^\s"'<>()[\]{}\\`|^]+/gi;

type ResultEvent = {
  isError: boolean;
  subtype: string;
  text: string;
  structuredOutput: unknown;
};

export type StreamSummary = {
  structuredOutput: unknown;
  text: string;
  toolResultUrls: string[];
  webSearchCalls: number;
  refused: boolean;
};

/** Why the runner killed the process: its time limit, `close()`, or a subscription-limit retry event. */
export type KillReason = "timeout" | "closed" | "limit";

export type Outcome =
  | { kind: "ok"; summary: StreamSummary }
  | { kind: "limit"; resetAt: Date | undefined }
  | { kind: "not-logged-in" }
  | { kind: "not-found" }
  | { kind: "error"; category: ClaudeCodeErrorCategory };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads `--output-format stream-json` output one line at a time; lines that are not JSON objects are skipped. */
export class StreamReader {
  private buffer = "";
  private result: ResultEvent | undefined;
  private limitSignal = false;
  private limitEventText = "";
  private rateLimitStreak = 0;
  private authSignal = false;
  private refusalSignal = false;
  private readonly webToolIds = new Set<string>();
  private readonly webSearchIds = new Set<string>();
  /** WebFetch tool_use id -> the URL Claude asked for (its own input, never proof the page exists). */
  private readonly fetchRequests = new Map<string, string>();
  private readonly urls = new Set<string>();

  /**
   * `onLimitSignal` runs once, when the retry events show a subscription limit: a `billing_error`, a retry
   * whose text names a usage limit, or the third `rate_limit` retry in a row.
   */
  constructor(private readonly onLimitSignal: () => void = () => {}) {}

  feed(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      this.line(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
    }
  }

  end(): void {
    this.line(this.buffer);
    this.buffer = "";
  }

  /**
   * A limit signal from the retry events always means a limit (the runner kills the call on it). Otherwise
   * a successful result wins, even after a timeout kill; then limit text beats login, login beats refusal,
   * and anything left is a plain error. A limit or a login problem is read from the stream's events and
   * result only, never from stderr: a crash can print anything there.
   */
  classify(exit: { stderr: string; killedFor: KillReason | undefined }, now: number): Outcome {
    if (exit.killedFor === "closed") return { kind: "error", category: "closed" };
    const result = this.result;
    const resultText = result?.text ?? "";
    if (this.limitSignal) return { kind: "limit", resetAt: parseResetAt(`${this.limitEventText}\n${resultText}`, now) };
    if (result && !result.isError) return { kind: "ok", summary: this.summary(result) };

    if (LIMIT_TEXT.test(resultText)) return { kind: "limit", resetAt: parseResetAt(resultText, now) };
    if (this.authSignal || AUTH_TEXT.test(resultText)) return { kind: "not-logged-in" };
    if (exit.killedFor === "timeout") return { kind: "error", category: "timeout" };
    if (MODEL_TEXT.test(`${resultText}\n${exit.stderr}`)) return { kind: "error", category: "model" };
    if (result && this.refusalSignal) return { kind: "ok", summary: { ...this.summary(result), structuredOutput: undefined } };
    if (result?.subtype.includes("structured_output")) return { kind: "error", category: "bad-output" };
    return { kind: "error", category: "crash" };
  }

  private summary(result: ResultEvent): StreamSummary {
    return {
      structuredOutput: result.structuredOutput,
      text: result.text,
      toolResultUrls: [...this.urls],
      webSearchCalls: this.webSearchIds.size,
      refused: this.refusalSignal,
    };
  }

  private line(raw: string): void {
    const text = raw.trim();
    if (!text.startsWith("{")) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (isRecord(event)) this.event(event);
  }

  private event(event: Record<string, unknown>): void {
    switch (event.type) {
      case "system":
        if (event.subtype === "api_retry" && typeof event.error === "string") this.retry(event, event.error);
        return;
      case "assistant":
        // An answer means the retries before it recovered.
        this.rateLimitStreak = 0;
        this.assistant(event.message);
        return;
      case "user":
        this.rateLimitStreak = 0;
        this.toolResults(event);
        return;
      case "result":
        if (event.stop_reason === "refusal") this.refusalSignal = true;
        this.result = {
          isError: event.is_error === true,
          subtype: typeof event.subtype === "string" ? event.subtype : "",
          text: typeof event.result === "string" ? event.result : "",
          structuredOutput: event.structured_output,
        };
        return;
    }
  }

  private retry(event: Record<string, unknown>, error: string): void {
    if (AUTH_CATEGORIES.has(error)) this.authSignal = true;
    const text = Object.entries(event)
      .filter(([key, value]) => !RETRY_EVENT_FIELDS.has(key) && typeof value === "string")
      .map(([, value]) => value as string)
      .join("\n");
    this.rateLimitStreak = error === "rate_limit" ? this.rateLimitStreak + 1 : 0;
    const limit =
      error === "billing_error" ||
      LIMIT_TEXT.test(text) ||
      (error === "rate_limit" && this.rateLimitStreak >= RATE_LIMIT_RETRIES_FOR_LIMIT);
    if (!limit || this.limitSignal) return;
    this.limitSignal = true;
    this.limitEventText = text;
    this.onLimitSignal();
  }

  private assistant(message: unknown): void {
    if (!isRecord(message)) return;
    if (message.stop_reason === "refusal") this.refusalSignal = true;
    if (!Array.isArray(message.content)) return;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      if (WEB_TOOLS.has(block.name)) this.webToolIds.add(block.id);
      if (block.name === "WebSearch") this.webSearchIds.add(block.id);
      if (block.name === "WebFetch" && isRecord(block.input) && typeof block.input.url === "string") {
        this.fetchRequests.set(block.id, block.input.url);
      }
    }
  }

  /**
   * Only what a tool returned counts as seen: WebSearch results (text and structured links) and the text of
   * a successful WebFetch. A failed call counts nothing, and a WebFetch never vouches for the URL it was
   * asked to fetch (a made-up URL can still answer with a 404 page or a redirect).
   */
  private toolResults(event: Record<string, unknown>): void {
    const message = event.message;
    if (!isRecord(message) || !Array.isArray(message.content)) return;
    let searchResult = false;
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
      if (!this.webToolIds.has(block.tool_use_id) || block.is_error === true) continue;
      const found = new Set<string>();
      collectUrls(block.content, found);
      const requested = this.fetchRequests.get(block.tool_use_id);
      if (requested !== undefined) for (const url of found) if (sameUrl(url, requested)) found.delete(url);
      for (const url of found) this.urls.add(url);
      if (this.webSearchIds.has(block.tool_use_id)) searchResult = true;
    }
    // Claude Code also attaches the tool's structured result next to the message. For WebSearch that is the
    // result links; for WebFetch it echoes the requested URL, so it is not read.
    if (searchResult) collectUrls(event.tool_use_result, this.urls);
  }
}

function collectUrls(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(URL_PATTERN)) into.add(match[0].replace(/[.,;:!?]+$/, ""));
  } else if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, into);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectUrls(item, into);
  }
}

function sameUrl(a: string, b: string): boolean {
  const trim = (url: string) => url.replace(/\/+$/, "").toLowerCase();
  return trim(a) === trim(b);
}

/**
 * Finds a reset time in a limit message. Forms handled: "...|<epoch seconds or ms>",
 * "resets 3pm" / "resets at 15:30" (next such local time), and an ISO timestamp.
 */
export function parseResetAt(text: string, now: number): Date | undefined {
  const epoch = /\|(\d{10}|\d{13})\b/.exec(text);
  if (epoch?.[1]) return new Date(epoch[1].length === 10 ? Number(epoch[1]) * 1000 : Number(epoch[1]));

  const clock = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (clock?.[1] && (clock[2] !== undefined || clock[3] !== undefined)) {
    let hours = Number(clock[1]);
    const minutes = Number(clock[2] ?? 0);
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem) {
      if (hours < 1 || hours > 12) return undefined;
      hours = (hours % 12) + (meridiem === "pm" ? 12 : 0);
    }
    if (hours > 23 || minutes > 59) return undefined;
    const at = new Date(now);
    at.setHours(hours, minutes, 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    return at;
  }

  const iso = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/.exec(text);
  if (iso) {
    const parsed = Date.parse(iso[0]);
    if (!Number.isNaN(parsed)) return new Date(parsed);
  }
  return undefined;
}
