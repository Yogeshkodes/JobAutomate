import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resolvePaths, type Paths } from "../../src/config/paths.js";
import { generatePairingCode, getPairingCode, rotatePairingCode } from "../../src/telegram/pairing.js";

let tmp: string;
let p: Paths;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobautomate-pairing-"));
  p = resolvePaths(tmp);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const readState = (): Record<string, unknown> => JSON.parse(fs.readFileSync(p.telegramStateFile, "utf8"));

describe("pairing code", () => {
  test("a generated code has 8 characters from A-Z and 2-9", () => {
    for (let i = 0; i < 50; i++) expect(generatePairingCode()).toMatch(/^[A-Z2-9]{8}$/);
    expect(generatePairingCode()).not.toBe(generatePairingCode());
  });

  test("getPairingCode creates the file on first use and then returns the same code", () => {
    expect(fs.existsSync(p.telegramStateFile)).toBe(false);
    const code = getPairingCode(p);
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    expect(readState()).toEqual({ pairingCode: code });
    expect(getPairingCode(p)).toBe(code);
  });

  test("rotatePairingCode replaces the code", () => {
    const first = getPairingCode(p);
    const second = rotatePairingCode(p);
    expect(second).toMatch(/^[A-Z2-9]{8}$/);
    expect(second).not.toBe(first);
    expect(getPairingCode(p)).toBe(second);
  });

  test("other fields in the file (offset and so on) are kept untouched", () => {
    fs.writeFileSync(p.telegramStateFile, JSON.stringify({ offset: 42, messageJobs: { "7": 3 }, pairingCode: "ABCDEFGH" }));
    expect(getPairingCode(p)).toBe("ABCDEFGH");
    const rotated = rotatePairingCode(p);
    expect(readState()).toEqual({ offset: 42, messageJobs: { "7": 3 }, pairingCode: rotated });
  });

  test("a file without a code gets one and keeps its other fields", () => {
    fs.writeFileSync(p.telegramStateFile, JSON.stringify({ offset: 9 }));
    const code = getPairingCode(p);
    expect(readState()).toEqual({ offset: 9, pairingCode: code });
  });

  test("an invalid stored code moves the file aside and starts fresh, without logging its contents", () => {
    fs.writeFileSync(p.telegramStateFile, JSON.stringify({ pairingCode: "bad-LEAKME" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const code = getPairingCode(p);
    expect(code).toMatch(/^[A-Z2-9]{8}$/);
    expect(readState()).toEqual({ pairingCode: code });
    const aside = fs.readdirSync(tmp).filter((name) => /^telegram-state\.corrupt-.+\.json$/.test(name));
    expect(aside).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain("LEAKME");
    vi.restoreAllMocks();
  });
});
