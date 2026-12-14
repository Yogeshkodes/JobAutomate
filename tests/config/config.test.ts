import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { generateExtensionToken, loadSecrets, saveSecrets, type Secrets } from "../../src/config/secrets.js";
import { DEFAULT_SETTINGS, SettingsSchema, loadSettings, saveSettings } from "../../src/config/settings.js";

const SEARCH_DEFAULTS = {
  enabled: false,
  everyHours: 12,
  roles: [],
  locations: [],
  regions: [],
  excludeKeywords: [],
  remoteOnly: false,
  country: "",
  maxAgeDays: 14,
  maxNewJobsPerRun: 25,
  maxNewJobsPerDay: 60,
  sources: { remotive: false, remoteok: true, himalayas: true, jobicy: true, arbeitnow: true, weworkremotely: true },
  boards: [],
  companies: [],
  webSearch: { enabled: false, maxSearchesPerDay: 10, generalSearchesPerRun: 3 },
  digest: { enabled: true, hour: 19 },
};

const AI_DEFAULTS = { mode: "api", claudeCommand: "claude", useApiKeysWhenLimited: false };

let tmp: string;
let p: Paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-config-"));
  p = resolvePaths(tmp);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const valid: Secrets = {
  anthropicApiKey: "sk-ant-test",
  gmailAddress: "me@gmail.com",
  gmailAppPassword: "abcd efgh ijkl mnop",
};

function errorMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
}

describe("resolvePaths", () => {
  test("creates the data dir and resumes dir and names the files", () => {
    const dir = path.join(tmp, "nested", "data");
    const paths = resolvePaths(dir);
    expect(fs.statSync(paths.dataDir).isDirectory()).toBe(true);
    expect(fs.statSync(paths.resumesDir).isDirectory()).toBe(true);
    expect(paths.dbFile).toBe(path.join(dir, "jobautomate.sqlite"));
    expect(paths.secretsFile).toBe(path.join(dir, "secrets.json"));
    expect(paths.settingsFile).toBe(path.join(dir, "settings.json"));
    expect(paths.profileFile).toBe(path.join(dir, "profile.json"));
    expect(paths.resumesDir).toBe(path.join(dir, "resumes"));
  });

  test("creates the browser profile and screenshots dirs and names the vault files", () => {
    const dir = path.join(tmp, "nested2", "data");
    const paths = resolvePaths(dir);
    expect(paths.browserProfileDir).toBe(path.join(dir, "browser-profile"));
    expect(paths.screenshotsDir).toBe(path.join(dir, "screenshots"));
    expect(fs.statSync(paths.browserProfileDir).isDirectory()).toBe(true);
    expect(fs.statSync(paths.screenshotsDir).isDirectory()).toBe(true);
    expect(paths.vaultKeyFile).toBe(path.join(dir, "vault.key"));
    expect(paths.vaultFile).toBe(path.join(dir, "vault.json"));
    // The vault files are created on first use, not here.
    expect(fs.existsSync(paths.vaultKeyFile)).toBe(false);
    expect(fs.existsSync(paths.vaultFile)).toBe(false);
  });
});

describe("telegram state path", () => {
  test("names telegram-state.json inside the data dir without creating it", () => {
    expect(p.telegramStateFile).toBe(path.join(tmp, "telegram-state.json"));
    expect(fs.existsSync(p.telegramStateFile)).toBe(false);
  });
});

describe("settings", () => {
  test("loadSettings returns defaults when file missing", () => {
    expect(loadSettings(resolvePaths(tmp))).toEqual({
      practiceMode: true,
      fitThreshold: 60,
      dailyCaps: { email: 20, form: 15, portal: 20 },
      portalApplyMode: "assisted",
      portalPacingSeconds: 90,
      allowAccountCreation: false,
      browserHeadless: false,
      models: { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" },
      search: SEARCH_DEFAULTS,
      ai: AI_DEFAULTS,
    });
  });

  test("loads an old settings file without ai as api mode", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({}));
    expect(loadSettings(p).ai).toEqual({ mode: "api", claudeCommand: "claude", useApiKeysWhenLimited: false });
  });

  test("rejects an empty claudeCommand", () => {
    expect(SettingsSchema.safeParse({ ai: { claudeCommand: "" } }).success).toBe(false);
  });

  test("search settings default to off with the D13 values", () => {
    expect(DEFAULT_SETTINGS.search).toEqual(SEARCH_DEFAULTS);
  });

  test("Remotive is off by default (its robots.txt blocks its API), but a saved choice to keep it on is not rewritten", () => {
    expect(DEFAULT_SETTINGS.search.sources.remotive).toBe(false);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ search: { enabled: true, sources: { remotive: true } } }));
    const s = loadSettings(p);
    expect(s.search.sources.remotive).toBe(true);
    saveSettings(p, s);
    expect(loadSettings(p).search.sources.remotive).toBe(true);
  });

  test("old settings files without search still load", () => {
    fs.writeFileSync(
      p.settingsFile,
      JSON.stringify({
        practiceMode: false,
        fitThreshold: 70,
        dailyCaps: { email: 5, form: 7, portal: 9 },
        portalApplyMode: "auto",
        portalPacingSeconds: 120,
        allowAccountCreation: true,
        browserHeadless: true,
        models: { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" },
      }),
    );
    const s = loadSettings(p);
    expect(s.search).toEqual(SEARCH_DEFAULTS);
    expect(s.practiceMode).toBe(false);
    expect(s.portalApplyMode).toBe("auto");
  });

  test("a partial search block gets the remaining defaults and survives a save", () => {
    fs.writeFileSync(
      p.settingsFile,
      JSON.stringify({ search: { enabled: true, roles: ["React Developer"], webSearch: { enabled: true }, sources: { remotive: false } } }),
    );
    const s = loadSettings(p);
    expect(s.search.enabled).toBe(true);
    expect(s.search.roles).toEqual(["React Developer"]);
    expect(s.search.everyHours).toBe(12);
    expect(s.search.webSearch).toEqual({ enabled: true, maxSearchesPerDay: 10, generalSearchesPerRun: 3 });
    expect(s.search.sources).toEqual({ ...SEARCH_DEFAULTS.sources, remotive: false });
    saveSettings(p, s);
    expect(loadSettings(p)).toEqual(s);
  });

  test("search numbers and lists are range checked", () => {
    const accepts = (search: unknown): boolean => {
      fs.writeFileSync(p.settingsFile, JSON.stringify({ search }));
      try {
        loadSettings(p);
        return true;
      } catch {
        return false;
      }
    };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);
    expect(accepts({ everyHours: 2 })).toBe(false);
    expect(accepts({ everyHours: 25 })).toBe(false);
    expect(accepts({ everyHours: 6.5 })).toBe(false);
    expect(accepts({ everyHours: 3 })).toBe(true);
    expect(accepts({ everyHours: 24 })).toBe(true);
    expect(accepts({ maxAgeDays: 0 })).toBe(false);
    expect(accepts({ maxAgeDays: 61 })).toBe(false);
    expect(accepts({ maxNewJobsPerRun: 0 })).toBe(false);
    expect(accepts({ maxNewJobsPerRun: 101 })).toBe(false);
    expect(accepts({ maxNewJobsPerDay: 301 })).toBe(false);
    expect(accepts({ maxNewJobsPerDay: 300 })).toBe(true);
    expect(accepts({ roles: many(31) })).toBe(false);
    expect(accepts({ roles: many(30) })).toBe(true);
    expect(accepts({ roles: ["x".repeat(101)] })).toBe(false);
    expect(accepts({ locations: ["x".repeat(100)] })).toBe(true);
    expect(accepts({ country: "in" })).toBe(false);
    expect(accepts({ country: "IND" })).toBe(false);
    expect(accepts({ country: "IN" })).toBe(true);
    expect(accepts({ country: "" })).toBe(true);
    expect(accepts({ webSearch: { maxSearchesPerDay: 0 } })).toBe(false);
    expect(accepts({ webSearch: { maxSearchesPerDay: 51 } })).toBe(false);
    expect(accepts({ webSearch: { generalSearchesPerRun: 11 } })).toBe(false);
    expect(accepts({ webSearch: { generalSearchesPerRun: 0 } })).toBe(true);
    expect(accepts({ digest: { hour: 24 } })).toBe(false);
    expect(accepts({ digest: { hour: 0 } })).toBe(true);
  });

  test("board ids are validated per kind", () => {
    const accepts = (kind: string, id: string, label = "L"): boolean => {
      fs.writeFileSync(p.settingsFile, JSON.stringify({ search: { boards: [{ kind, id, label, enabled: true }] } }));
      try {
        loadSettings(p);
        return true;
      } catch {
        return false;
      }
    };
    expect(accepts("workday", "acme.wd5.myworkdayjobs.com/acme/External")).toBe(true);
    expect(accepts("workday", "https://acme.wd5.myworkdayjobs.com/acme/External")).toBe(false);
    expect(accepts("workday", "../x")).toBe(false);
    for (const kind of ["greenhouse", "lever", "ashby"]) {
      expect(accepts(kind, "linkedin.com")).toBe(false);
      expect(accepts(kind, "LinkedIn")).toBe(false);
      expect(accepts(kind, "lnkd.in")).toBe(false);
    }
    expect(accepts("workday", "linkedin.com/x")).toBe(false);
    expect(accepts("workday", "acme.wd5.myworkdayjobs.com/acme")).toBe(false);
    expect(accepts("greenhouse", "acme-corp")).toBe(true);
    expect(accepts("greenhouse", "../x")).toBe(false);
    expect(accepts("greenhouse", "https://boards.greenhouse.io/acme")).toBe(false);
    expect(accepts("greenhouse", "-acme")).toBe(false);
    expect(accepts("greenhouse", "a".repeat(101))).toBe(false);
    expect(accepts("lever", "acme")).toBe(true);
    expect(accepts("lever", "eu:acme")).toBe(true);
    expect(accepts("lever", "us:acme")).toBe(false);
    expect(accepts("lever", "eu:")).toBe(false);
    expect(accepts("ashby", "acme.io")).toBe(true);
    expect(accepts("ashby", "acme/x")).toBe(false);
    expect(accepts("taleo", "acme")).toBe(false);
    expect(accepts("ashby", "acme", "")).toBe(false);
  });

  test("a careersDomain that is LinkedIn is refused", () => {
    const accepts = (c: Record<string, unknown>): boolean => {
      fs.writeFileSync(p.settingsFile, JSON.stringify({ search: { companies: [{ enabled: true, ...c }] } }));
      try {
        loadSettings(p);
        return true;
      } catch {
        return false;
      }
    };
    expect(accepts({ name: "X", careersDomain: "www.linkedin.com" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "linkedin.com" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "lnkd.in" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "LinkedIn.com." })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "https://careers.deloitte.com" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "careers.deloitte.com/jobs" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "not a host" })).toBe(false);
    expect(accepts({ name: "X", careersDomain: "careers.deloitte.com" })).toBe(true);
    expect(accepts({ name: "X" })).toBe(true);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ search: { companies: [{ name: "X", enabled: true, careersDomain: "Careers.Deloitte.COM" }] } }));
    expect(loadSettings(p).search.companies[0]?.careersDomain).toBe("careers.deloitte.com");
    expect(accepts({ name: "" })).toBe(false);
    expect(accepts({ name: "n".repeat(101) })).toBe(false);
  });

  test("an old Phase 1 settings file loads with the form-channel defaults", () => {
    fs.writeFileSync(
      p.settingsFile,
      JSON.stringify({
        practiceMode: false,
        fitThreshold: 70,
        dailyCaps: { email: 5 },
        models: { triage: "claude-haiku-5-5", writing: "claude-opus-5-5" },
      }),
    );
    const s = loadSettings(p);
    expect(s.dailyCaps).toEqual({ email: 5, form: 15, portal: 20 });
    expect(s.allowAccountCreation).toBe(false);
    expect(s.browserHeadless).toBe(false);
    expect(s.practiceMode).toBe(false);
  });

  test("the form cap must be a non-negative whole number", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { form: -1 } }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { form: 2.5 } }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { form: 0 } }));
    expect(loadSettings(p).dailyCaps.form).toBe(0);
  });

  test("an old Phase 3 settings file loads with the portal defaults", () => {
    fs.writeFileSync(
      p.settingsFile,
      JSON.stringify({ practiceMode: false, dailyCaps: { email: 5, form: 7 }, allowAccountCreation: true }),
    );
    const s = loadSettings(p);
    expect(s.dailyCaps).toEqual({ email: 5, form: 7, portal: 20 });
    expect(s.portalApplyMode).toBe("assisted");
    expect(s.portalPacingSeconds).toBe(90);
    expect(s.allowAccountCreation).toBe(true);
  });

  test("portalApplyMode only accepts off, assisted or auto", () => {
    for (const mode of ["off", "assisted", "auto"]) {
      fs.writeFileSync(p.settingsFile, JSON.stringify({ portalApplyMode: mode }));
      expect(loadSettings(p).portalApplyMode).toBe(mode);
    }
    fs.writeFileSync(p.settingsFile, JSON.stringify({ portalApplyMode: "yolo" }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
  });

  test("the portal cap must be a non-negative whole number", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { portal: -1 } }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { portal: 1.5 } }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ dailyCaps: { portal: 0 } }));
    expect(loadSettings(p).dailyCaps.portal).toBe(0);
  });

  test("portal pacing must be a whole number of at least 45 seconds", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ portalPacingSeconds: 44 }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ portalPacingSeconds: 60.5 }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
    fs.writeFileSync(p.settingsFile, JSON.stringify({ portalPacingSeconds: 45 }));
    expect(loadSettings(p).portalPacingSeconds).toBe(45);
  });

  test("loadSettings merges a partial file over defaults", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ practiceMode: false }));
    expect(loadSettings(p).practiceMode).toBe(false);
    expect(loadSettings(p).dailyCaps.email).toBe(20);
  });

  test("a partial nested file keeps the other nested defaults", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ models: { triage: "other-model" } }));
    expect(loadSettings(p).models).toEqual({ triage: "other-model", writing: "claude-opus-5-5" });
  });

  test("saveSettings then loadSettings round-trips", () => {
    const s = { ...loadSettings(p), fitThreshold: 75 };
    saveSettings(p, s);
    expect(loadSettings(p)).toEqual(s);
  });

  test("a corrupt settings file throws an error naming the file but not its contents", () => {
    fs.writeFileSync(p.settingsFile, "{ not json PRIVATE-CONTENT");
    const message = errorMessage(() => loadSettings(p));
    expect(message).toMatch(/settings\.json/);
    expect(message).not.toContain("PRIVATE-CONTENT");
  });

  test("a settings file that fails the schema throws naming the file", () => {
    fs.writeFileSync(p.settingsFile, JSON.stringify({ fitThreshold: 500 }));
    expect(() => loadSettings(p)).toThrow(/settings\.json/);
  });
});

describe("secrets", () => {
  test("loadSecrets is null when missing", () => {
    expect(loadSecrets(p)).toBeNull();
  });

  test("secrets round-trip", () => {
    saveSecrets(p, valid);
    expect(loadSecrets(p)).toEqual(valid);
  });

  test("saveSecrets rejects an invalid gmail address and writes nothing", () => {
    expect(() => saveSecrets(p, { ...valid, gmailAddress: "not-an-email" })).toThrow();
    expect(fs.existsSync(p.secretsFile)).toBe(false);
  });

  test("loads secrets without anthropicApiKey", () => {
    fs.writeFileSync(p.secretsFile, JSON.stringify({ gmailAddress: "me@gmail.com", gmailAppPassword: "abcd efgh ijkl mnop" }));
    const loaded = loadSecrets(p);
    expect(loaded).not.toBeNull();
    expect(loaded?.anthropicApiKey).toBeUndefined();
  });

  test("saveSecrets rejects an empty api key", () => {
    expect(() => saveSecrets(p, { ...valid, anthropicApiKey: "" })).toThrow();
  });

  test("a corrupt secrets file throws without leaking its contents", () => {
    fs.writeFileSync(p.secretsFile, "sk-ant-LEAKME not json");
    const message = errorMessage(() => loadSecrets(p));
    expect(message).toMatch(/secrets\.json/);
    expect(message).not.toContain("sk-ant-LEAKME");
  });

  test("a schema-invalid secrets file does not leak values in the error", () => {
    fs.writeFileSync(p.secretsFile, JSON.stringify({ ...valid, gmailAddress: "bad-address-LEAKME" }));
    const message = errorMessage(() => loadSecrets(p));
    expect(message).toMatch(/secrets\.json/);
    expect(message).not.toContain("LEAKME");
    expect(message).not.toContain("sk-ant-test");
  });

  test("a Phase 2 secrets file without the telegram and extension fields still loads", () => {
    fs.writeFileSync(p.secretsFile, JSON.stringify(valid));
    const loaded = loadSecrets(p);
    expect(loaded).toEqual(valid);
    expect(loaded?.telegramBotToken).toBeUndefined();
    expect(loaded?.telegramChatId).toBeUndefined();
    expect(loaded?.extensionToken).toBeUndefined();
  });

  test("the telegram and extension fields round-trip", () => {
    const full: Secrets = {
      ...valid,
      telegramBotToken: "123456:ABC-def",
      telegramChatId: -1001234567890,
      extensionToken: "ab".repeat(32),
    };
    saveSecrets(p, full);
    expect(loadSecrets(p)).toEqual(full);
  });

  test("a chat id must be a whole number and the extension token must be hex", () => {
    expect(() => saveSecrets(p, { ...valid, telegramChatId: 1.5 })).toThrow(/telegramChatId/);
    expect(() => saveSecrets(p, { ...valid, extensionToken: "not hex!" })).toThrow(/extensionToken/);
    expect(() => saveSecrets(p, { ...valid, telegramBotToken: "has space" })).toThrow(/telegramBotToken/);
    expect(fs.existsSync(p.secretsFile)).toBe(false);
  });

  test("an old secrets file without extra keys loads unchanged", () => {
    fs.writeFileSync(p.secretsFile, JSON.stringify(valid));
    const loaded = loadSecrets(p);
    expect(loaded).toEqual(valid);
    expect(loaded?.extraAnthropicApiKeys).toBeUndefined();
  });

  test("extra API keys round-trip with duplicates removed, in order", () => {
    saveSecrets(p, { ...valid, extraAnthropicApiKeys: ["sk-ant-two", "sk-ant-three", "sk-ant-two"] });
    expect(loadSecrets(p)?.extraAnthropicApiKeys).toEqual(["sk-ant-two", "sk-ant-three"]);
  });

  test("more than 10 extra keys are refused", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `sk-ant-key${i}`);
    expect(() => saveSecrets(p, { ...valid, extraAnthropicApiKeys: eleven })).toThrow(/extraAnthropicApiKeys/);
    expect(fs.existsSync(p.secretsFile)).toBe(false);
    // Ten distinct keys are fine, and so are eleven entries that dedupe to ten.
    saveSecrets(p, { ...valid, extraAnthropicApiKeys: [...eleven.slice(0, 10), "sk-ant-key0"] });
    expect(loadSecrets(p)?.extraAnthropicApiKeys).toHaveLength(10);
  });

  test("an extra key must be non-empty and have no spaces", () => {
    expect(() => saveSecrets(p, { ...valid, extraAnthropicApiKeys: [""] })).toThrow(/extraAnthropicApiKeys/);
    expect(() => saveSecrets(p, { ...valid, extraAnthropicApiKeys: ["sk-ant two"] })).toThrow(/extraAnthropicApiKeys/);
    expect(fs.existsSync(p.secretsFile)).toBe(false);
  });

  test("a Claude Code login token is refused as the main key and as an extra key, without echoing it", () => {
    const oat = "sk-ant-oat01-LEAKME";
    const main = errorMessage(() => saveSecrets(p, { ...valid, anthropicApiKey: oat }));
    const extra = errorMessage(() => saveSecrets(p, { ...valid, extraAnthropicApiKeys: ["sk-ant-two", oat] }));
    expect(main).toMatch(/anthropicApiKey/);
    expect(extra).toMatch(/extraAnthropicApiKeys/);
    expect(`${main} ${extra}`).not.toContain("LEAKME");
    expect(fs.existsSync(p.secretsFile)).toBe(false);
  });

  test("subscription tokens round-trip deduplicated; anything else is refused without echoing it", () => {
    saveSecrets(p, { ...valid, claudeSubscriptionTokens: ["sk-ant-oat01-ONE", "sk-ant-oat01-TWO", "sk-ant-oat01-ONE"] });
    expect(loadSecrets(p)?.claudeSubscriptionTokens).toEqual(["sk-ant-oat01-ONE", "sk-ant-oat01-TWO"]);

    const apiKey = errorMessage(() => saveSecrets(p, { ...valid, claudeSubscriptionTokens: ["sk-ant-api03-APILEAK"] }));
    expect(apiKey).toMatch(/claudeSubscriptionTokens/);
    expect(apiKey).not.toContain("APILEAK");
    const eleven = Array.from({ length: 11 }, (_, i) => `sk-ant-oat01-T${i}`);
    expect(() => saveSecrets(p, { ...valid, claudeSubscriptionTokens: eleven })).toThrow(/claudeSubscriptionTokens/);
    expect(() => saveSecrets(p, { ...valid, claudeSubscriptionTokens: ["sk-ant-oat01 x"] })).toThrow(/claudeSubscriptionTokens/);
    expect(loadSecrets(p)?.claudeSubscriptionTokens).toEqual(["sk-ant-oat01-ONE", "sk-ant-oat01-TWO"]);
  });

  test("generateExtensionToken gives 32 random bytes as 64 hex characters", () => {
    const a = generateExtensionToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(generateExtensionToken()).not.toBe(a);
  });

  test.skipIf(process.platform === "win32")("secrets file is written with mode 0600", () => {
    saveSecrets(p, valid);
    expect(fs.statSync(p.secretsFile).mode & 0o777).toBe(0o600);
  });
});
