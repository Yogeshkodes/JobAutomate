import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Paths } from "./paths.js";
import { invalidFields, readJsonFile, writeJsonFile } from "./json-file.js";

/** At most this many keys besides the main one. */
export const MAX_EXTRA_API_KEYS = 10;

export const LOGIN_TOKEN_MESSAGE =
  "This looks like a Claude Code login token, not an API key. Create an API key at console.anthropic.com.";

/**
 * Claude Code subscription login tokens start with this prefix. They are not meant for
 * third-party apps, so they are refused wherever an API key is saved.
 */
export function isClaudeCodeLoginToken(key: string): boolean {
  return key.trim().startsWith("sk-ant-oat");
}

export const SecretsSchema = z.object({
  /** The first key Claude calls use. Optional: subscription mode needs no API key. */
  anthropicApiKey: z.string().min(1).optional(),
  /**
   * Optional further keys, tried in order when the keys before them cannot serve a call (see
   * src/ai/keyPool.ts). Duplicates are dropped. Files from before this field load unchanged.
   */
  extraAnthropicApiKeys: z
    .array(z.string().min(1).regex(/^\S+$/, "Must not contain spaces"))
    .transform((keys) => [...new Set(keys)])
    .refine((keys) => keys.length <= MAX_EXTRA_API_KEYS, `At most ${MAX_EXTRA_API_KEYS} extra keys`)
    .optional(),
  gmailAddress: z.email(),
  gmailAppPassword: z.string().min(1),
  /** From @BotFather. Optional: Telegram is off until it is set. */
  telegramBotToken: z.string().min(1).regex(/^\S+$/, "Must not contain spaces").optional(),
  /** The one chat allowed to talk to the bot. Set when `/start <pairing code>` is accepted. */
  telegramChatId: z.number().int().optional(),
  /** Bearer token the browser extension sends to POST /api/intake. 32 random bytes as hex. */
  extensionToken: z.string().regex(/^[0-9a-f]{32,}$/).optional(),
});
export type Secrets = z.infer<typeof SecretsSchema>;

/**
 * What may be saved: the stored shape, minus Claude Code login tokens. Loading stays lenient, so a
 * file saved before this check still starts the app, and the setup page then asks for an API key.
 */
export const SaveSecretsSchema = SecretsSchema.superRefine((s, ctx) => {
  if (s.anthropicApiKey !== undefined && isClaudeCodeLoginToken(s.anthropicApiKey)) {
    ctx.addIssue({ code: "custom", path: ["anthropicApiKey"], message: LOGIN_TOKEN_MESSAGE });
  }
  for (const [index, key] of (s.extraAnthropicApiKeys ?? []).entries()) {
    if (isClaudeCodeLoginToken(key)) {
      ctx.addIssue({ code: "custom", path: ["extraAnthropicApiKeys", index], message: LOGIN_TOKEN_MESSAGE });
    }
  }
});

export function generateExtensionToken(): string {
  return randomBytes(32).toString("hex");
}

export function loadSecrets(p: Paths): Secrets | null {
  return readJsonFile(p.secretsFile, SecretsSchema) ?? null;
}

export function saveSecrets(p: Paths, s: Secrets): void {
  const parsed = SaveSecretsSchema.safeParse(s);
  if (!parsed.success) {
    // Name the bad fields only; the values are secrets.
    throw new Error(`Invalid secrets: ${invalidFields(parsed.error)}`);
  }
  writeJsonFile(p.secretsFile, parsed.data, 0o600);
}
