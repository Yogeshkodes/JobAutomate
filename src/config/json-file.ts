import fs from "node:fs";
import path from "node:path";
import type { ZodType } from "zod";

/**
 * Reads and validates a JSON file. Returns undefined when the file does not exist.
 * Errors name the file and the invalid field paths, never the file contents, because
 * some of these files hold secrets or personal data.
 */
export function readJsonFile<T>(file: string, schema: ZodType<T>): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read ${path.basename(file)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${path.basename(file)} is not valid JSON`);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new Error(`${path.basename(file)} is invalid at: ${invalidFields(result.error)}`);
  }
  return result.data;
}

/** Field paths of a zod error, without the offending values. */
export function invalidFields(error: { issues: { path: PropertyKey[] }[] }): string {
  const fields = error.issues.map((i) => i.path.map(String).join(".") || "(root)");
  return [...new Set(fields)].join(", ");
}

export function writeJsonFile(file: string, data: unknown, mode?: number): void {
  const body = `${JSON.stringify(data, null, 2)}\n`;
  if (mode === undefined) {
    fs.writeFileSync(file, body, "utf8");
    return;
  }
  fs.writeFileSync(file, body, { encoding: "utf8", mode });
  // `mode` only applies when the file is created, so tighten an existing file too.
  fs.chmodSync(file, mode);
}
