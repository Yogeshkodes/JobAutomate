import { z } from "zod";
import type { Paths } from "./paths.js";
import { invalidFields, readJsonFile, writeJsonFile } from "./json-file.js";

export const SecretsSchema = z.object({
  anthropicApiKey: z.string().min(1),
  gmailAddress: z.email(),
  gmailAppPassword: z.string().min(1),
});
export type Secrets = z.infer<typeof SecretsSchema>;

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
