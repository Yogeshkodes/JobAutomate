import Anthropic, { APIError } from "@anthropic-ai/sdk";
import type { ExtractParsedContentFromBetaParams, ParsedBetaMessage } from "@anthropic-ai/sdk/lib/beta-parser";
import type { ExtractParsedContentFromParams, ParsedMessage } from "@anthropic-ai/sdk/lib/parser";

type RequestOptions = Parameters<Anthropic["messages"]["create"]>[1];
type MessageParams = Anthropic.MessageCreateParamsNonStreaming;
type BetaMessageParams = Anthropic.Beta.MessageCreateParamsNonStreaming;

/**
 * The part of the Anthropic client the app calls: plain and beta `parse` for triage and writing,
 * `create` for web search. A real `Anthropic` client fits this type, and so does a key pool.
 */
export type ClaudeClient = {
  messages: {
    create(params: MessageParams, options?: RequestOptions): Promise<Anthropic.Message>;
    parse<P extends MessageParams>(
      params: P,
      options?: RequestOptions,
    ): Promise<ParsedMessage<ExtractParsedContentFromParams<P>>>;
  };
  beta: {
    messages: {
      parse<P extends BetaMessageParams>(
        params: P,
        options?: RequestOptions,
      ): Promise<ParsedBetaMessage<ExtractParsedContentFromBetaParams<P>>>;
    };
  };
};

export type KeyPoolOptions = {
  /** Builds the client for one key. Tests pass fakes; the default is the real SDK client. */
  makeClient?: (apiKey: string) => ClaudeClient;
  /** Milliseconds since the epoch. */
  now?: () => number;
  log?: (line: string) => void;
};

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const MAX_COOLDOWN_MS = 60 * 60 * 1000;
export const NO_CREDIT_COOLDOWN_MS = 60 * 60 * 1000;

type Slot = { client: ClaudeClient; rejected: boolean; coolUntil: number };

/** Why a key could not serve a call, or null when the error must reach the caller as it is. */
type Refusal = { kind: "rejected" } | { kind: "cool"; ms: number; why: string };

/**
 * Only errors where Anthropic refused the call before doing any work move it to the next key.
 * Anything else (bad request, 5xx, network, timeout, abort) may have been billed or half done, so
 * repeating it on another key could spend twice; it is thrown as it is.
 */
function refusalOf(err: unknown, now: number): Refusal | null {
  if (!(err instanceof APIError)) return null;
  if (err.status === 401 || err.status === 403) return { kind: "rejected" };
  if (err.status === 429) return { kind: "cool", ms: retryAfterMs(err.headers, now), why: "hit a rate limit" };
  if (err.status === 400 && /credit balance is too low/i.test(err.apiMessage ?? err.message)) {
    return { kind: "cool", ms: NO_CREDIT_COOLDOWN_MS, why: "is out of credit" };
  }
  return null;
}

/** `retry-after` in seconds or as an HTTP date; 60 s when absent or unreadable, never more than 1 h. */
function retryAfterMs(headers: Headers | undefined, now: number): number {
  const raw = headers?.get("retry-after")?.trim();
  let ms = Number.NaN;
  if (raw) {
    if (/^\d+(\.\d+)?$/.test(raw)) ms = Number(raw) * 1000;
    else {
      const at = Date.parse(raw);
      if (!Number.isNaN(at)) ms = at - now;
    }
  }
  if (!Number.isFinite(ms) || ms < 0) ms = DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  return Math.min(ms, MAX_COOLDOWN_MS);
}

/**
 * One Claude client over several API keys. Each call goes to the first key that is neither
 * rejected nor cooling down, and moves on to the next key only when Anthropic refused the call
 * (401/403: the key is skipped until the secrets change and a new pool is built; 429: cooled for
 * its retry-after; 400 "credit balance is too low": cooled for an hour). When no key can serve the
 * call, the last refusal is thrown, so callers see the same SDK errors as with one key.
 *
 * With one key the plain client is returned, so a single key behaves exactly as without a pool.
 * The SDK's own retries (maxRetries) still happen inside each key's client, as the caller set them.
 * Keys never appear in logs or errors; logs name a key by its position ("key 2 of 3").
 */
export function createKeyPool(apiKeys: readonly string[], opts: KeyPoolOptions = {}): ClaudeClient {
  if (apiKeys.length === 0) throw new Error("A Claude key pool needs at least one API key.");
  const makeClient = opts.makeClient ?? ((apiKey: string) => new Anthropic({ apiKey }));
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const slots: Slot[] = apiKeys.map((key) => ({ client: makeClient(key), rejected: false, coolUntil: 0 }));
  const only = slots.length === 1 ? slots[0] : undefined;
  if (only) return only.client;

  let lastRefusal: unknown = null;
  const label = (index: number): string => `Claude API key ${index + 1} of ${slots.length}`;

  async function run<T>(call: (client: ClaudeClient) => Promise<T>): Promise<T> {
    for (const [index, slot] of slots.entries()) {
      if (slot.rejected || slot.coolUntil > now()) continue;
      try {
        return await call(slot.client);
      } catch (err) {
        const at = now();
        const refusal = refusalOf(err, at);
        if (refusal === null) throw err;
        lastRefusal = err;
        if (refusal.kind === "rejected") {
          slot.rejected = true;
          log(`${label(index)} was rejected (HTTP ${(err as APIError).status}); it is skipped until the keys are saved again.`);
        } else {
          slot.coolUntil = at + refusal.ms;
          log(`${label(index)} ${refusal.why}; it rests for ${Math.ceil(refusal.ms / 1000)} s.`);
        }
      }
    }
    if (lastRefusal !== null) throw lastRefusal;
    // Unreachable: a key only becomes unusable after a refusal, which is remembered above.
    throw new Error("No Claude API key can be used right now.");
  }

  return {
    messages: {
      create: (params, options) => run((client) => client.messages.create(params, options)),
      parse: (params, options) => run((client) => client.messages.parse(params, options)),
    },
    beta: {
      messages: {
        parse: (params, options) => run((client) => client.beta.messages.parse(params, options)),
      },
    },
  };
}
