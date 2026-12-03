import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../config/json-file.js";
import type { Paths } from "../config/paths.js";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALGORITHM = "aes-256-gcm";

// Hosts start with a letter or digit, which also keeps names like "__proto__" out of the file.
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

const Base64 = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);

const EncryptedSchema = z.object({ iv: Base64, tag: Base64, data: Base64 });
const EntrySchema = z.object({
  username: z.string(),
  password: EncryptedSchema,
  createdAt: z.string(),
});
const VaultFileSchema = z.record(z.string(), EntrySchema);

type Encrypted = z.infer<typeof EncryptedSchema>;
type Entry = z.infer<typeof EntrySchema>;

export type Login = { username: string; password: string };
export type LoginSummary = { host: string; username: string; createdAt: string };

/**
 * Encrypted store for site logins (AES-256-GCM). The key lives in its own file and each
 * password is encrypted with a fresh IV. Host and username are bound to the ciphertext as
 * additional authenticated data, so an entry cannot be moved to another host or user
 * without detection. Errors name the host or the file, never a password.
 */
export class Vault {
  constructor(private readonly paths: Paths) {}

  get(host: string): Login | null {
    const normalised = normaliseHost(host);
    const entry = this.readEntries().get(normalised);
    if (!entry) return null;
    return { username: entry.username, password: this.decrypt(normalised, entry) };
  }

  set(host: string, username: string, password: string): void {
    const normalised = normaliseHost(host);
    if (password.length === 0) throw new Error("Cannot store an empty password");
    const entries = this.readEntries();
    // Read the key (or fail on a missing one next to an existing vault) before creating one.
    const key = this.loadKey({ create: true, vaultExists: entries.size > 0 });
    entries.set(normalised, {
      username,
      password: encrypt(key, aad(normalised, username), password),
      createdAt: new Date().toISOString(),
    });
    writeJsonFile(this.paths.vaultFile, Object.fromEntries(entries), 0o600);
  }

  /** Hosts and usernames only. Never includes passwords. */
  list(): LoginSummary[] {
    return [...this.readEntries()].map(([host, e]) => ({
      host,
      username: e.username,
      createdAt: e.createdAt,
    }));
  }

  reveal(host: string): string | null {
    return this.get(host)?.password ?? null;
  }

  private readEntries(): Map<string, Entry> {
    const parsed = readJsonFile(this.paths.vaultFile, VaultFileSchema);
    return new Map(Object.entries(parsed ?? {}));
  }

  private decrypt(host: string, entry: Entry): string {
    const key = this.loadKey({ create: false, vaultExists: true });
    try {
      return decryptValue(key, aad(host, entry.username), entry.password);
    } catch {
      // Node's own message is generic, but keep the failure text under our control.
      throw new Error(`Could not decrypt the vault entry for ${host} (wrong key or damaged data)`);
    }
  }

  private loadKey(opts: { create: boolean; vaultExists: boolean }): Buffer {
    const file = this.paths.vaultKeyFile;
    const name = path.basename(file);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Could not read ${name}`);
      if (opts.vaultExists) {
        // A fresh key would orphan every stored login, so refuse instead of replacing it.
        throw new Error(`${name} is missing, so the stored logins cannot be decrypted`);
      }
      if (!opts.create) throw new Error(`${name} is missing`);
      return this.createKey(file, name);
    }
    const key = Buffer.from(raw.trim(), "hex");
    if (!/^[0-9a-f]+$/i.test(raw.trim()) || key.length !== KEY_BYTES) {
      throw new Error(`${name} is not a valid ${KEY_BYTES * 8}-bit key`);
    }
    return key;
  }

  private createKey(file: string, name: string): Buffer {
    const key = crypto.randomBytes(KEY_BYTES);
    try {
      // "wx" never overwrites a key that appeared in the meantime.
      fs.writeFileSync(file, `${key.toString("hex")}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return this.loadKey({ create: false, vaultExists: true });
      throw new Error(`Could not write ${name}`);
    }
    fs.chmodSync(file, 0o600);
    return key;
  }
}

function normaliseHost(host: string): string {
  const normalised = host.trim().toLowerCase().replace(/\.$/, "");
  if (!HOST_PATTERN.test(normalised)) throw new Error("Invalid host for the vault");
  return normalised;
}

function aad(host: string, username: string): Buffer {
  return Buffer.from(JSON.stringify([host, username]), "utf8");
}

function encrypt(key: Buffer, aadBytes: Buffer, plaintext: string): Encrypted {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadBytes);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

function decryptValue(key: Buffer, aadBytes: Buffer, enc: Encrypted): string {
  const iv = Buffer.from(enc.iv, "base64");
  const tag = Buffer.from(enc.tag, "base64");
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("bad iv or tag length");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aadBytes);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(Buffer.from(enc.data, "base64")), decipher.final()]).toString("utf8");
}

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_+=?";
const PASSWORD_LENGTH = 20;

/** Uniform random index below `limit` from crypto.randomBytes (rejection sampling, no modulo bias). */
function randomIndex(limit: number): number {
  const range = 0x1_0000;
  const maxUnbiased = range - (range % limit);
  for (;;) {
    const value = crypto.randomBytes(2).readUInt16BE(0);
    if (value < maxUnbiased) return value % limit;
  }
}

function pick(chars: string): string {
  return chars.charAt(randomIndex(chars.length));
}

/** 20 characters from crypto.randomBytes with at least one upper-case, lower-case, digit and symbol. */
export function generatePassword(): string {
  const all = UPPER + LOWER + DIGITS + SYMBOLS;
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < PASSWORD_LENGTH) chars.push(pick(all));
  // Fisher-Yates, so the guaranteed characters do not sit at fixed positions.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    const tmp = chars[i] as string;
    chars[i] = chars[j] as string;
    chars[j] = tmp;
  }
  return chars.join("");
}
