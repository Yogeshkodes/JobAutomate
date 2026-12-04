import fs from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";
import { invalidFields } from "../config/json-file.js";
import type { Paths } from "../config/paths.js";

/**
 * Reads data/telegram-state.json for the pairing code and the state store. A file that is not valid
 * JSON, or that fails the schema, is moved aside to `telegram-state.corrupt-<timestamp>.json` and
 * treated as missing: the app starts with a fresh state (a new pairing code) instead of failing the
 * setup page and every bot update. The secrets file is not touched, so a bound chat stays bound.
 *
 * Only corruption is recovered. A file that cannot be read at all (locked, no permission) throws, so
 * a brief lock by an antivirus never makes the state disappear.
 *
 * Nothing from the file is logged: the single log line names the file only.
 */
export function readTelegramStateFile<T>(p: Paths, schema: ZodType<T>): T | undefined {
  const file = p.telegramStateFile;
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${path.basename(file)}`);
  }

  let problem: string | null = null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
    problem = `invalid at: ${invalidFields(parsed.error)}`;
  } catch {
    problem = "not valid JSON";
  }

  const aside = path.join(path.dirname(file), `telegram-state.corrupt-${new Date().toISOString().replace(/[-:.]/g, "")}.json`);
  try {
    fs.renameSync(file, aside);
  } catch {
    throw new Error(`${path.basename(file)} is ${problem} and could not be moved aside`);
  }
  console.error(
    `${path.basename(file)} was ${problem} and was moved to ${path.basename(aside)}. Starting with a fresh Telegram state: a new pairing code is shown on the setup page.`,
  );
  return undefined;
}
