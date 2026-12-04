import { z } from "zod";
import type { Paths } from "./paths.js";
import { readJsonFile, writeJsonFile } from "./json-file.js";

const DEFAULT_MODELS = { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" };

export const SettingsSchema = z.object({
  practiceMode: z.boolean().default(true),
  fitThreshold: z.number().min(0).max(100).default(60),
  dailyCaps: z
    .object({
      email: z.number().int().min(0).default(20),
      form: z.number().int().min(0).default(15),
      portal: z.number().int().min(0).default(20),
    })
    .default({ email: 20, form: 15, portal: 20 }),
  /** off: never touch a portal; assisted: fill in, the user clicks the final button; auto: submits by itself. */
  portalApplyMode: z.enum(["off", "assisted", "auto"]).default("assisted"),
  /** Minimum gap between two portal applications. Slow on purpose: fast, regular clicks get accounts restricted. */
  portalPacingSeconds: z.number().int().min(45).default(90),
  allowAccountCreation: z.boolean().default(false),
  browserHeadless: z.boolean().default(false),
  models: z
    .object({
      triage: z.string().min(1).default(DEFAULT_MODELS.triage),
      writing: z.string().min(1).default(DEFAULT_MODELS.writing),
    })
    .default(DEFAULT_MODELS),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

export function loadSettings(p: Paths): Settings {
  return readJsonFile(p.settingsFile, SettingsSchema) ?? structuredClone(DEFAULT_SETTINGS);
}

export function saveSettings(p: Paths, s: Settings): void {
  writeJsonFile(p.settingsFile, SettingsSchema.parse(s));
}
