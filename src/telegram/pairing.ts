import { randomInt } from "node:crypto";
import { z } from "zod";
import type { Paths } from "../config/paths.js";
import { writeJsonFile } from "../config/json-file.js";
import { readTelegramStateFile } from "./stateFile.js";

/**
 * data/telegram-state.json is one JSON object that several parts of the Telegram feature share:
 *
 *   {
 *     "pairingCode": "K7M2QX9R",   // this module: 8 characters, A-Z and 2-9
 *     ...                          // the state store (Task 2) adds its own fields, e.g. the poll offset
 *   }
 *
 * This module reads and writes only `pairingCode`. Every other field is carried over unchanged, so
 * the state store can extend the same file without the two stepping on each other. All access is
 * synchronous, so one read-modify-write cannot interleave with another inside the one app process.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;

const PairingFileSchema = z.looseObject({
  pairingCode: z.string().regex(/^[A-Z2-9]{8}$/).optional(),
});

export function generatePairingCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

function readState(p: Paths): z.infer<typeof PairingFileSchema> {
  return readTelegramStateFile(p, PairingFileSchema) ?? {};
}

/** The current pairing code. A first call (or a file without a code) creates and stores one. */
export function getPairingCode(p: Paths): string {
  const state = readState(p);
  if (state.pairingCode !== undefined) return state.pairingCode;
  return rotatePairingCode(p);
}

/** Replaces the pairing code with a new random one and returns it. */
export function rotatePairingCode(p: Paths): string {
  const state = readState(p);
  const pairingCode = generatePairingCode();
  writeJsonFile(p.telegramStateFile, { ...state, pairingCode });
  return pairingCode;
}
