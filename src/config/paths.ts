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
};

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function defaultDataDir(): string {
  const fromEnv = process.env["JOBAUTOMATE_DATA_DIR"]?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(repoRoot, "data");
}

export function resolvePaths(dataDir: string = defaultDataDir()): Paths {
  const resolved = path.resolve(dataDir);
  const resumesDir = path.join(resolved, "resumes");
  fs.mkdirSync(resumesDir, { recursive: true });
  return {
    dataDir: resolved,
    dbFile: path.join(resolved, "jobautomate.sqlite"),
    secretsFile: path.join(resolved, "secrets.json"),
    settingsFile: path.join(resolved, "settings.json"),
    profileFile: path.join(resolved, "profile.json"),
    resumesDir,
  };
}
