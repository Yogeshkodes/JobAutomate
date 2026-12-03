import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Paths } from "./paths.js";
import { invalidFields, readJsonFile, writeJsonFile } from "./json-file.js";

export const SecretsSchema = z.object({
  anthropicApiKey: z.string().min(1),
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

export function generateExtensionToken(): string {
  return randomBytes(32).toString("hex");
}

export function loadSecrets(p: Paths): Secrets | null {
  return readJsonFile(p.secretsFile, SecretsSchema) ?? null;
}

export function saveSecrets(p: Paths, s: Secrets): void {
  const parsed = SecretsSchema.safeParse(s);
  if (!parsed.success) {
    // Name the bad fields only; the values are secrets.
    throw new Error(`Invalid secrets: ${invalidFields(parsed.error)}`);
  }
  writeJsonFile(p.secretsFile, parsed.data, 0o600);
}
