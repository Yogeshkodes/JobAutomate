import { z } from "zod";
import type { Paths } from "./paths.js";
import { readJsonFile, writeJsonFile } from "./json-file.js";
import { BoardSchema, CompanyPrefSchema } from "../search/types.js";

const DEFAULT_MODELS = { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" };

const TermList = z.array(z.string().max(100)).max(30).default([]);

/**
 * Auto search (Phase 5). Off for new installs; every field has a default, so settings files written
 * before this block existed still load. Nested objects use `prefault` so a partial block fills in the rest.
 */
const SearchSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  everyHours: z.number().int().min(3).max(24).default(12),
  roles: TermList,
  locations: TermList,
  regions: TermList,
  excludeKeywords: TermList,
  remoteOnly: z.boolean().default(false),
  country: z.union([z.literal(""), z.string().regex(/^[A-Z]{2}$/)]).default(""),
  maxAgeDays: z.number().int().min(1).max(60).default(14),
  maxNewJobsPerRun: z.number().int().min(1).max(100).default(25),
  maxNewJobsPerDay: z.number().int().min(1).max(300).default(60),
  sources: z
    .object({
      // Off by default: Remotive's robots.txt disallows /api/*, so it could only ever report "blocked by robots.txt".
      // A settings file that already says true keeps it.
      remotive: z.boolean().default(false),
      remoteok: z.boolean().default(true),
      himalayas: z.boolean().default(true),
      jobicy: z.boolean().default(true),
      arbeitnow: z.boolean().default(true),
      weworkremotely: z.boolean().default(true),
    })
    .prefault({}),
  boards: z.array(BoardSchema).default([]),
  companies: z.array(CompanyPrefSchema).default([]),
  webSearch: z
    .object({
      enabled: z.boolean().default(false),
      maxSearchesPerDay: z.number().int().min(1).max(50).default(10),
      generalSearchesPerRun: z.number().int().min(0).max(10).default(3),
    })
    .prefault({}),
  digest: z
    .object({
      enabled: z.boolean().default(true),
      hour: z.number().int().min(0).max(23).default(19),
    })
    .prefault({}),
});

/**
 * Which Claude the app talks to. "api" uses the saved API keys; "subscription" runs the local
 * Claude Code command. Old settings files without this block load as "api".
 */
const AiSettingsSchema = z.object({
  mode: z.enum(["api", "subscription"]).default("api"),
  claudeCommand: z.string().min(1).default("claude"),
  /** Subscription mode only: fall back to the API keys after the subscription limit is reached. */
  useApiKeysWhenLimited: z.boolean().default(false),
});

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
  search: SearchSettingsSchema.prefault({}),
  ai: AiSettingsSchema.prefault({}),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({});

export function loadSettings(p: Paths): Settings {
  return readJsonFile(p.settingsFile, SettingsSchema) ?? structuredClone(DEFAULT_SETTINGS);
}

export function saveSettings(p: Paths, s: Settings): void {
  writeJsonFile(p.settingsFile, SettingsSchema.parse(s));
}
