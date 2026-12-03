import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Paths = {
  dataDir: string;
  dbFile: string;
  secretsFile: string;
  settingsFile: string;
  profileFile: string;
  resumesDir: string;
  /** Persistent Chromium profile used by the form channel. */
  browserProfileDir: string;
  screenshotsDir: string;
  /** AES key for the login vault. Created on first use. */
  vaultKeyFile: string;
  vaultFile: string;
  /** Telegram poll offset, message-to-job map and pairing code. Created on first use. */
  telegramStateFile: string;
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function defaultDataDir(): string {
  const fromEnv = process.env["JOBAUTOMATE_DATA_DIR"]?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(repoRoot, "data");
}

export function resolvePaths(dataDir: string = defaultDataDir()): Paths {
  const resolved = path.resolve(dataDir);
  const resumesDir = path.join(resolved, "resumes");
  const browserProfileDir = path.join(resolved, "browser-profile");
  const screenshotsDir = path.join(resolved, "screenshots");
  fs.mkdirSync(resumesDir, { recursive: true });
  fs.mkdirSync(browserProfileDir, { recursive: true });
  fs.mkdirSync(screenshotsDir, { recursive: true });
  return {
    dataDir: resolved,
    dbFile: path.join(resolved, "jobautomate.sqlite"),
    secretsFile: path.join(resolved, "secrets.json"),
    settingsFile: path.join(resolved, "settings.json"),
    profileFile: path.join(resolved, "profile.json"),
    resumesDir,
    browserProfileDir,
    screenshotsDir,
    vaultKeyFile: path.join(resolved, "vault.key"),
    vaultFile: path.join(resolved, "vault.json"),
    telegramStateFile: path.join(resolved, "telegram-state.json"),
  };
}
